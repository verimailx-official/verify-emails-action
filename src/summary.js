import { VERDICTS } from './inputs.js';

/**
 * Normalise counts from either the job `summary` object or a parsed results CSV
 * into the four verdicts the action reports.
 *
 * The API's summary object historically carries both `unknown` and
 * `unresolved`; both mean "no definite answer", so they are merged into
 * `unresolved`. `role`, `disposable` and `catch_all` are attributes rather than
 * verdicts and are not counted here.
 *
 * @param {Record<string, number>|null|undefined} raw
 * @returns {{valid:number, invalid:number, risky:number, unresolved:number}}
 */
function normaliseCounts(raw) {
  const src = raw || {};
  const get = (k) => {
    const v = src[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };

  return {
    valid: get('valid'),
    invalid: get('invalid'),
    risky: get('risky'),
    unresolved: get('unresolved') + get('unknown'),
  };
}

/**
 * Render the GitHub job summary markdown.
 *
 * @param {object} o
 * @param {string} o.jobId
 * @param {number} o.total
 * @param {{valid:number,invalid:number,risky:number,unresolved:number}} o.counts
 * @param {string[]} o.failOn
 * @param {number} o.failedCount
 * @param {string} o.resultsPath
 * @param {boolean} o.countsFromCsv
 * @returns {string}
 */
function renderSummary(o) {
  const { counts, total } = o;
  const pct = (n) => (total > 0 ? `${((n / total) * 100).toFixed(1)}%` : '—');

  const rows = [
    ['✅ Valid', counts.valid, 'Mailbox exists and accepts mail'],
    ['❌ Invalid', counts.invalid, 'Mailbox or domain does not exist — will bounce'],
    ['⚠️ Risky', counts.risky, 'Deliverable but uncertain (catch-all, role or disposable)'],
    [
      '❔ Unresolved',
      counts.unresolved,
      'No definite answer from the receiving server — retry later, not a failure',
    ],
  ];

  const accounted = counts.valid + counts.invalid + counts.risky + counts.unresolved;

  const lines = [
    '## VeriMailX email verification',
    '',
    `**${total}** address${total === 1 ? '' : 'es'} checked · job \`${o.jobId}\``,
    '',
    '| Result | Count | Share | Meaning |',
    '| --- | ---: | ---: | --- |',
  ];

  for (const [label, count, meaning] of rows) {
    lines.push(`| ${label} | ${count} | ${pct(count)} | ${meaning} |`);
  }

  if (accounted < total) {
    lines.push(
      `| — Not reported | ${total - accounted} | ${pct(total - accounted)} | ` +
        'No verdict recorded for these rows |'
    );
  }

  lines.push('');

  if (o.failOn.length === 0) {
    lines.push('`fail-on: none` — this step reports only and never fails the build.');
  } else {
    const spec = o.failOn.map((v) => `\`${v}\``).join(', ');
    lines.push(
      o.failedCount > 0
        ? `**Failing:** ${o.failedCount} address${
            o.failedCount === 1 ? '' : 'es'
          } matched \`fail-on\` (${spec}).`
        : `**Passing:** no address matched \`fail-on\` (${spec}).`
    );
  }

  if (o.resultsPath) {
    lines.push('', `Full per-address results written to \`${o.resultsPath}\`.`);
  }

  lines.push(
    '',
    '<sub>Verdicts are evidence-based, not guarantees: catch-all domains are ' +
      'scored rather than confirmed, and `unresolved` means the check could not ' +
      'be completed, not that the address is bad.</sub>'
  );

  if (!o.countsFromCsv) {
    lines.push(
      '',
      '<sub>Counts taken from the job summary; the results CSV was not parsed.</sub>'
    );
  }

  return lines.join('\n');
}

/**
 * How many addresses match the fail-on verdict set.
 *
 * @param {{valid:number,invalid:number,risky:number,unresolved:number}} counts
 * @param {string[]} failOn
 * @returns {number}
 */
function countFailures(counts, failOn) {
  return failOn.reduce((acc, v) => acc + (counts[v] || 0), 0);
}

export { normaliseCounts, renderSummary, countFailures, VERDICTS };
