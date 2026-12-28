import fs from 'fs';
import path from 'path';

import { VeriMailXClient, WAIT_MAX_EMAILS, WAIT_MAX_SECONDS } from './client.js';
import { extractEmails, splitEmailList, countResultsCsv } from './csv.js';
import {
  parseFailOn,
  parseApiKey,
  parseNumber,
  looksLikeEmail,
  dedupe,
} from './inputs.js';
import { normaliseCounts, renderSummary, countFailures } from './summary.js';

const TERMINAL = new Set(['completed', 'failed']);

// How many 100-address chunks run at the same time.
const CHUNK_CONCURRENCY = 4;

/**
 * The whole action, with every side effect injected so it is testable.
 *
 * @param {object} deps
 * @param {(name: string) => string} deps.getInput
 * @param {(name: string, value: string) => void} deps.setOutput
 * @param {(value: string) => void} deps.setSecret
 * @param {(msg: string) => void} deps.info
 * @param {(msg: string) => void} deps.warning
 * @param {(msg: string) => void} deps.setFailed
 * @param {(md: string) => Promise<void>} deps.writeSummary
 * @param {(ms: number) => Promise<void>} deps.sleep
 * @param {() => number} [deps.now]
 * @param {string} [deps.workspace]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {string} [deps.baseUrl] Test-only API base URL injection.
 * @param {{readFileSync: Function, writeFileSync: Function, mkdirSync: Function}} [deps.fs]
 * @returns {Promise<void>}
 */
async function run(deps) {
  const io = deps.fs || fs;
  const now = deps.now || Date.now;
  const workspace = deps.workspace || process.env.GITHUB_WORKSPACE || process.cwd();

  const apiKey = parseApiKey(deps.getInput('api-key'));
  // Mask before anything else can echo it.
  deps.setSecret(apiKey);

  const failOn = parseFailOn(deps.getInput('fail-on'));
  const timeoutMinutes = parseNumber(deps.getInput('timeout-minutes'), {
    name: 'timeout-minutes',
    fallback: 30,
    min: 1,
    max: 360,
  });
  const pollSeconds = parseNumber(deps.getInput('poll-interval-seconds'), {
    name: 'poll-interval-seconds',
    fallback: 10,
    min: 5,
    max: 120,
  });
  const outputFile = String(deps.getInput('output-file') || '').trim();
  const baseUrl = deps.baseUrl;

  const emails = collectEmails(deps, io, workspace);
  deps.info(`Submitting ${emails.length} address${emails.length === 1 ? '' : 'es'}.`);

  const client = new VeriMailXClient({ apiKey, baseUrl, fetchImpl: deps.fetchImpl });

  await client.verifyKey();
  deps.info('API key accepted.');

  // Fast mode: up to 100 addresses per request, answered in the same call.
  // Bigger lists go in chunks of 100, a few at a time; a chunk that is not
  // finished within the wait falls back to polling its job.
  const chunks = chunk(emails, WAIT_MAX_EMAILS);
  if (chunks.length > 1) {
    deps.info(`Verifying in ${chunks.length} chunks of up to ${WAIT_MAX_EMAILS}.`);
  }
  const deadline = now() + timeoutMinutes * 60000;
  const wantCsv = outputFile !== '';

  const parts = await mapLimit(chunks, CHUNK_CONCURRENCY, (list, i) =>
    verifyChunk(client, list, {
      label: chunks.length > 1 ? ` (chunk ${i + 1}/${chunks.length})` : '',
      wantCsv,
      deadline,
      pollMs: pollSeconds * 1000,
      sleep: deps.sleep,
      info: deps.info,
      warning: deps.warning,
      now,
    })
  );

  const jobIds = parts.map((p) => p.jobId);
  const jobId = jobIds.join(',');
  deps.setOutput('job-id', jobId);

  let counts = { valid: 0, invalid: 0, risky: 0, unresolved: 0 };
  let countsFromCsv = true;
  let reportedTotal = 0;
  for (const p of parts) {
    counts.valid += p.counts.valid;
    counts.invalid += p.counts.invalid;
    counts.risky += p.counts.risky;
    counts.unresolved += p.counts.unresolved;
    countsFromCsv = countsFromCsv && p.perAddress;
    reportedTotal += p.total;
  }

  let resultsPath = '';
  if (wantCsv) {
    const csvParts = parts.map((p) => p.csvText);
    if (csvParts.every((t) => t != null)) {
      resultsPath = writeResults(io, workspace, outputFile, mergeCsv(csvParts));
      deps.info(`Results CSV written to ${resultsPath}`);
    } else {
      deps.warning('At least one job carried no downloadable results; no results CSV was written.');
    }
  }
  deps.setOutput('results-path', resultsPath);

  const failedCount = countFailures(counts, failOn);

  deps.setOutput('total', String(reportedTotal));
  deps.setOutput('valid', String(counts.valid));
  deps.setOutput('invalid', String(counts.invalid));
  deps.setOutput('risky', String(counts.risky));
  deps.setOutput('unresolved', String(counts.unresolved));
  deps.setOutput('failed-count', String(failedCount));

  deps.info(
    `valid=${counts.valid} invalid=${counts.invalid} risky=${counts.risky} ` +
      `unresolved=${counts.unresolved}`
  );

  if (counts.unresolved > 0) {
    deps.warning(
      `${counts.unresolved} address${
        counts.unresolved === 1 ? '' : 'es'
      } came back unresolved: the receiving server gave no definite answer ` +
        '(timeout or temporary throttling). Retry these later; they are not invalid.'
    );
  }

  await deps.writeSummary(
    renderSummary({
      jobId: jobIds.length === 1 ? jobId : `${jobIds.length} jobs`,
      total: reportedTotal,
      counts,
      failOn,
      failedCount,
      resultsPath,
      countsFromCsv,
    })
  );

  if (failedCount > 0) {
    deps.setFailed(
      `${failedCount} of ${reportedTotal} address${
        reportedTotal === 1 ? '' : 'es'
      } matched fail-on (${failOn.join(', ')}).` +
        (resultsPath ? ` See ${resultsPath} for the per-address verdicts.` : '')
    );
  }
}

/**
 * Resolve the address list from the `emails` or `file` input.
 *
 * @param {any} deps
 * @param {any} io
 * @param {string} workspace
 * @returns {string[]}
 */
function collectEmails(deps, io, workspace) {
  const emailsInput = String(deps.getInput('emails') || '').trim();
  const fileInput = String(deps.getInput('file') || '').trim();

  if (emailsInput !== '' && fileInput !== '') {
    throw new Error('Set either `emails` or `file`, not both.');
  }
  if (emailsInput === '' && fileInput === '') {
    throw new Error('Set one of `emails` (a newline-separated list) or `file` (a CSV/TXT path).');
  }

  /** @type {string[]} */
  let raw;
  if (fileInput !== '') {
    const resolved = resolveInWorkspace(workspace, fileInput);
    let text;
    try {
      text = io.readFileSync(resolved, 'utf8');
    } catch (err) {
      throw new Error(`Could not read \`file\` at ${fileInput}: ${err && err.message}`);
    }
    raw = extractEmails(text, fileInput, deps.getInput('column'));
  } else {
    raw = splitEmailList(emailsInput);
  }

  const unique = dedupe(raw);
  const malformed = unique.filter((e) => !looksLikeEmail(e));
  const emails = unique.filter((e) => looksLikeEmail(e));

  if (malformed.length > 0) {
    deps.warning(
      `Skipped ${malformed.length} line(s) that are not email addresses, ` +
        `e.g. ${JSON.stringify(malformed[0])}. ` +
        (fileInput !== ''
          ? 'If the file has a header or several columns, set `column`.'
          : '')
    );
  }
  if (raw.length !== unique.length) {
    deps.info(`Removed ${raw.length - unique.length} duplicate address(es).`);
  }
  if (emails.length === 0) {
    throw new Error('No email addresses to verify after parsing the input.');
  }

  return emails;
}

/**
 * Keep file reads and writes inside the workspace.
 *
 * @param {string} workspace
 * @param {string} p
 * @returns {string}
 */
function resolveInWorkspace(workspace, p) {
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, p);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(
      `Refusing to use a path outside the workspace: ${p}`
    );
  }
  return resolved;
}

/**
 * @param {any} io
 * @param {string} workspace
 * @param {string} outputFile
 * @param {string} text
 * @returns {string} the path written
 */
function writeResults(io, workspace, outputFile, text) {
  const resolved = resolveInWorkspace(workspace, outputFile);
  io.mkdirSync(path.dirname(resolved), { recursive: true });
  io.writeFileSync(resolved, text, 'utf8');
  return outputFile;
}

/**
 * Poll the job until it reaches a terminal state or the deadline passes.
 *
 * @param {import('./client').VeriMailXClient} client
 * @param {string} jobId
 * @param {{deadline:number, pollMs:number, sleep:Function, info:Function, now:Function}} o
 * @returns {Promise<any>}
 */
async function pollUntilDone(client, jobId, o) {
  let lastProgress = -1;

  for (;;) {
    const job = await client.getJob(jobId);

    if (TERMINAL.has(job.status)) {
      return job;
    }

    const progress =
      typeof job.progress_percent === 'number' ? job.progress_percent : null;
    if (progress != null && progress !== lastProgress) {
      o.info(`Job ${jobId}: ${job.status}, ${progress}% (${job.processed || 0}/${job.total || '?'})`);
      lastProgress = progress;
    }

    if (o.now() + o.pollMs > o.deadline) {
      throw new Error(
        `Timed out waiting for job ${jobId} after the configured timeout-minutes. ` +
          'The job is still running on VeriMailX; its results stay available in ' +
          'the dashboard, and the signed CSV link is valid for one hour after it ' +
          'completes. Raise `timeout-minutes` for lists this size.'
      );
    }

    await o.sleep(o.pollMs);
  }
}


/**
 * Verify one chunk (at most 100 addresses) in fast mode, falling back to
 * polling when the server answers 202.
 *
 * @returns {Promise<{jobId:string,total:number,counts:{valid:number,invalid:number,risky:number,unresolved:number},perAddress:boolean,csvText:string|null}>}
 */
async function verifyChunk(client, emails, o) {
  const accepted = await client.submitBulk(emails, { wait: WAIT_MAX_SECONDS });
  const { jobId } = accepted;
  let job = accepted.job;
  if (job) {
    o.info(`Job ${jobId}${o.label}: ${accepted.total} addresses verified in one call.`);
  } else {
    o.info(
      `Job ${jobId}${o.label} accepted (${accepted.total} addresses` +
        (accepted.creditsUsed != null ? `, ${accepted.creditsUsed} credits used` : '') +
        ').'
    );
    job = await pollUntilDone(client, jobId, o);
  }

  if (job.status === 'failed') {
    throw new Error(
      `VeriMailX job ${jobId} failed${job.error ? `: ${job.error}` : ''}. ` +
        'Credits for a failed job are refunded automatically.'
    );
  }

  // Counts: results CSV, then the inline results[], then the job summary.
  let counts = normaliseCounts(job.summary);
  let perAddress = false;
  let csvText = null;

  const needCsv = o.wantCsv || !Array.isArray(job.results);
  if (needCsv && job.download_url) {
    try {
      csvText = await client.downloadResults(job.download_url);
    } catch (err) {
      o.warning(`${err.message} Counts fall back to the job summary.`);
    }
  } else if (needCsv) {
    o.warning(`Job ${jobId} carried no download_url.`);
  }

  const fromCsv = csvText != null ? countResultsCsv(csvText) : null;
  if (fromCsv) {
    counts = normaliseCounts(fromCsv);
    perAddress = true;
  } else if (Array.isArray(job.results)) {
    counts = normaliseCounts(countResultRows(job.results));
    perAddress = true;
  }

  return {
    jobId,
    total: typeof job.total === 'number' ? job.total : accepted.total,
    counts,
    perAddress,
    csvText,
  };
}

/**
 * Tally the `result` field of fast-mode `results[]` rows.
 *
 * @param {Array<{result?: string}>} rows
 * @returns {Record<string, number>}
 */
function countResultRows(rows) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const r of rows) {
    const k = String((r && r.result) || '').toLowerCase();
    if (k) out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/**
 * Join per-chunk results CSVs: header from the first, data rows from all.
 *
 * @param {string[]} texts
 * @returns {string}
 */
function mergeCsv(texts) {
  if (texts.length === 1) return texts[0];
  const out = [];
  texts.forEach((t, i) => {
    let body = t;
    if (i > 0) {
      const nl = body.indexOf('\n');
      body = nl === -1 ? '' : body.slice(nl + 1);
    }
    if (body !== '' && !body.endsWith('\n')) body += '\n';
    out.push(body);
  });
  return out.join('');
}

/**
 * @template T
 * @param {T[]} list
 * @param {number} size
 * @returns {T[][]}
 */
function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Map with bounded concurrency, preserving order. The first error rejects.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export {
  run,
  collectEmails,
  pollUntilDone,
  resolveInWorkspace,
  verifyChunk,
  mergeCsv,
  chunk,
  countResultRows,
};
