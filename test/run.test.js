import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';

import { run } from '../src/run.js';

const RESULTS_CSV =
  'Email,Result,Catch-All,Free Provider,Role-Based,Disposable,MX Host,Reason,' +
  'Deliverability Score,Syntax Valid,DNS Valid,MX Valid,SMTP Valid,Role Detected,' +
  'Disposable Provider,Checked At\n' +
  'ok@example.com,valid,no,no,no,no,mx.example.com,mailbox_verified,95,yes,yes,yes,yes,,,2026-11-10T00:00:00Z\n' +
  'gone@example.com,invalid,no,no,no,no,mx.example.com,mailbox_not_found,2,yes,yes,yes,no,,,2026-11-10T00:00:00Z\n' +
  'info@example.com,risky,yes,no,yes,no,mx.example.com,catch_all_domain,60,yes,yes,yes,yes,info,,2026-11-10T00:00:00Z\n' +
  'slow@example.com,unresolved,,no,no,no,mx.example.com,server_did_not_respond,,yes,yes,yes,,,,2026-11-10T00:00:00Z\n';

/**
 * Build a harness that captures everything the action does.
 *
 * @param {object} o
 * @param {Record<string,string>} o.inputs
 * @param {(url:string, init:any)=>{status:number, body?:any, text?:string}} o.router
 * @param {Record<string,string>} [o.files]
 */
function harness(o) {
  const outputs = {};
  const logs = [];
  const warnings = [];
  const secrets = [];
  const written = {};
  let failure = null;
  let summaryMd = null;
  const requests = [];

  // Keep fixture keys portable across Windows and POSIX path separators.
  const workspacePath = (p) => path.relative('/ws', p).split(path.sep).join('/');

  const files = o.files || {};

  const deps = {
    getInput: (name) => (o.inputs[name] === undefined ? '' : o.inputs[name]),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    setSecret: (value) => secrets.push(value),
    info: (m) => logs.push(m),
    warning: (m) => warnings.push(m),
    setFailed: (m) => {
      failure = m;
    },
    writeSummary: async (md) => {
      summaryMd = md;
    },
    sleep: async () => {},
    now: () => 1000,
    workspace: '/ws',
    baseUrl: o.baseUrl ?? 'https://api.example.test',
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init: init || {} });
      const r = o.router(String(url), init || {});
      const text = r.text != null ? r.text : JSON.stringify(r.body === undefined ? null : r.body);
      return {
        status: r.status,
        ok: r.status >= 200 && r.status < 300,
        text: async () => text,
      };
    },
    fs: {
      readFileSync: (p) => {
        const key = workspacePath(p);
        if (!(key in files)) {
          const err = new Error(`ENOENT: no such file or directory, open '${p}'`);
          err.code = 'ENOENT';
          throw err;
        }
        return files[key];
      },
      writeFileSync: (p, text) => {
        written[workspacePath(p)] = text;
      },
      mkdirSync: () => {},
    },
  };

  return {
    deps,
    outputs,
    logs,
    warnings,
    secrets,
    written,
    requests,
    get failure() {
      return failure;
    },
    get summary() {
      return summaryMd;
    },
  };
}

/** Standard happy-path router: key ok, job accepted, completes immediately. */
function happyRouter(overrides = {}) {
  const summary = overrides.summary || {
    valid: 1,
    invalid: 1,
    risky: 1,
    unresolved: 1,
    unknown: 0,
  };
  let polls = 0;
  const pollsBeforeDone = overrides.pollsBeforeDone || 0;

  return (url, init) => {
    if (url.endsWith('/account')) {
      return { status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } };
    }
    if (init.method === 'POST' && url.endsWith('/bulk-validate')) {
      const sent = JSON.parse(init.body);
      return {
        status: 202,
        body: {
          job_id: 'job-xyz',
          status: 'processing',
          total: sent.emails.length,
          credits_used: sent.emails.length,
        },
      };
    }
    if (url.includes('job_id=job-xyz')) {
      polls += 1;
      if (polls <= pollsBeforeDone) {
        return {
          status: 200,
          body: { job_id: 'job-xyz', status: 'processing', total: 4, processed: 2, progress_percent: 50 },
        };
      }
      return {
        status: 200,
        body: Object.assign(
          {
            job_id: 'job-xyz',
            status: 'completed',
            total: 4,
            processed: 4,
            progress_percent: 100,
            summary,
            download_url: 'https://storage.example.test/signed.csv',
            download_url_expires_in: 3600,
            error: null,
          },
          overrides.job || {}
        ),
      };
    }
    if (url.startsWith('https://storage.example.test/')) {
      return { status: 200, text: overrides.csv !== undefined ? overrides.csv : RESULTS_CSV };
    }
    throw new Error(`unexpected request to ${url}`);
  };
}

test('end to end: verifies a list, writes the CSV, sets outputs and a summary', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com\ngone@example.com\ninfo@example.com\nslow@example.com',
      'fail-on': 'invalid',
      'output-file': 'out/results.csv',
    },
    router: happyRouter({ pollsBeforeDone: 2 }),
  });

  await run(h.deps);

  assert.deepStrictEqual(h.secrets, ['vk_test'], 'the key must be masked exactly once');
  assert.strictEqual(h.outputs['job-id'], 'job-xyz');
  assert.strictEqual(h.outputs.total, '4');
  assert.strictEqual(h.outputs.valid, '1');
  assert.strictEqual(h.outputs.invalid, '1');
  assert.strictEqual(h.outputs.risky, '1');
  assert.strictEqual(h.outputs.unresolved, '1');
  assert.strictEqual(h.outputs['failed-count'], '1');
  assert.strictEqual(h.outputs['results-path'], 'out/results.csv');

  assert.strictEqual(h.written['out/results.csv'], RESULTS_CSV);
  assert.match(h.summary, /VeriMailX email verification/);
  assert.match(h.summary, /job `job-xyz`/);
  assert.match(h.failure, /1 of 4 addresses matched fail-on \(invalid\)/);
});

test('fail-on none reports without failing the step', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com\ngone@example.com\ninfo@example.com\nslow@example.com',
      'fail-on': 'none',
      'output-file': '',
    },
    router: happyRouter(),
  });

  await run(h.deps);

  assert.strictEqual(h.failure, null);
  assert.strictEqual(h.outputs['failed-count'], '0');
  assert.strictEqual(h.outputs['results-path'], '');
  assert.deepStrictEqual(Object.keys(h.written), [], 'no file when output-file is empty');
});

test('fail-on invalid,risky counts both', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com\ngone@example.com\ninfo@example.com\nslow@example.com',
      'fail-on': 'invalid,risky',
    },
    router: happyRouter(),
  });

  await run(h.deps);
  assert.strictEqual(h.outputs['failed-count'], '2');
  assert.match(h.failure, /2 of 4/);
});

test('unresolved never fails by default and raises a warning explaining it', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'slow@example.com',
      'fail-on': 'invalid',
    },
    router: happyRouter({
      csv: 'Email,Result\nslow@example.com,unresolved\n',
      summary: { valid: 0, invalid: 0, risky: 0, unresolved: 1 },
    }),
  });

  await run(h.deps);

  assert.strictEqual(h.failure, null);
  assert.strictEqual(h.outputs.unresolved, '1');
  const warn = h.warnings.join('\n');
  assert.match(warn, /no definite answer/);
  assert.match(warn, /not invalid/);
});

test('reads addresses from a CSV file and de-duplicates them', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      file: 'data/contacts.csv',
      'fail-on': 'none',
    },
    files: {
      'data/contacts.csv':
        'name,email\nAda,ok@example.com\nAda again,OK@example.com\nAlan,gone@example.com\n',
    },
    router: happyRouter(),
  });

  await run(h.deps);

  const post = h.requests.find((r) => r.init.method === 'POST');
  assert.deepStrictEqual(JSON.parse(post.init.body).emails, [
    'ok@example.com',
    'gone@example.com',
  ]);
  assert.match(h.logs.join('\n'), /Removed 1 duplicate/);
});

test('warns about lines that are not addresses instead of submitting them', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com\nnot-an-address\n',
      'fail-on': 'none',
    },
    router: happyRouter(),
  });

  await run(h.deps);

  const post = h.requests.find((r) => r.init.method === 'POST');
  assert.deepStrictEqual(JSON.parse(post.init.body).emails, ['ok@example.com']);
  assert.match(h.warnings.join('\n'), /Skipped 1 line/);
});

test('rejects both emails and file, and neither', async () => {
  const both = harness({
    inputs: { 'api-key': 'vk_test', emails: 'a@x.com', file: 'f.csv' },
    router: () => ({ status: 404, body: {} }),
  });
  await assert.rejects(() => run(both.deps), /either `emails` or `file`, not both/);

  const neither = harness({
    inputs: { 'api-key': 'vk_test' },
    router: () => ({ status: 404, body: {} }),
  });
  await assert.rejects(() => run(neither.deps), /Set one of `emails`/);
});

test('refuses a file path that escapes the workspace', async () => {
  const h = harness({
    inputs: { 'api-key': 'vk_test', file: '../../etc/passwd' },
    router: () => ({ status: 404, body: {} }),
  });
  await assert.rejects(() => run(h.deps), /outside the workspace/);
});

test('an invalid key fails before any address is submitted', async () => {
  const h = harness({
    inputs: { 'api-key': 'vk_wrong', emails: 'a@x.com' },
    router: () => ({ status: 401, body: { error: 'Invalid API key', code: 'INVALID_API_KEY' } }),
  });

  await assert.rejects(() => run(h.deps), /rejected the API key/);
  assert.strictEqual(
    h.requests.filter((r) => r.init.method === 'POST').length,
    0,
    'no credits may be spent when the key is bad'
  );
});

test('a key without the vk_ prefix is rejected locally, with no HTTP call', async () => {
  const h = harness({
    inputs: { 'api-key': 'oops', emails: 'a@x.com' },
    router: () => ({ status: 200, body: {} }),
  });
  await assert.rejects(() => run(h.deps), /start with "vk_"/);
  assert.strictEqual(h.requests.length, 0);
});

test('a failed job fails the run and mentions the refund', async () => {
  const h = harness({
    inputs: { 'api-key': 'vk_test', emails: 'a@x.com' },
    router: happyRouter({
      job: { status: 'failed', error: 'backend unavailable', summary: null, download_url: null },
    }),
  });

  await assert.rejects(() => run(h.deps), /failed: backend unavailable.*refunded/s);
});

test('a timeout explains that the job is still running server-side', async () => {
  let t = 0;
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'a@x.com',
      'timeout-minutes': '1',
    },
    router: (url, init) => {
      if (url.endsWith('/account')) {
        return { status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } };
      }
      if (init.method === 'POST') {
        return { status: 202, body: { job_id: 'job-xyz', total: 1 } };
      }
      return { status: 200, body: { job_id: 'job-xyz', status: 'processing', progress_percent: 10 } };
    },
  });
  h.deps.now = () => {
    t += 30000;
    return t;
  };

  await assert.rejects(() => run(h.deps), /Timed out waiting for job job-xyz.*still running/s);
});

test('falls back to the job summary when the CSV cannot be downloaded', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'a@x.com\nb@x.com',
      'fail-on': 'none',
    },
    router: (url, init) => {
      if (url.endsWith('/account')) return { status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } };
      if (init.method === 'POST') return { status: 202, body: { job_id: 'job-xyz', total: 2 } };
      if (url.includes('job_id=job-xyz')) {
        return {
          status: 200,
          body: {
            job_id: 'job-xyz',
            status: 'completed',
            total: 2,
            summary: { valid: 2, invalid: 0, risky: 0, unresolved: 0 },
            download_url: 'https://storage.example.test/signed.csv',
          },
        };
      }
      return { status: 403, text: 'expired' };
    },
  });

  await run(h.deps);

  assert.strictEqual(h.outputs.valid, '2');
  assert.match(h.warnings.join('\n'), /expire one hour after/);
  assert.match(h.summary, /Counts taken from the job summary/);
});

test('the API key never appears in any outgoing URL, output, log or summary', async () => {
  const KEY = 'vk_do_not_leak_me_123';
  const h = harness({
    inputs: {
      'api-key': KEY,
      emails: 'ok@example.com',
      'fail-on': 'none',
    },
    router: happyRouter({ csv: 'Email,Result\nok@example.com,valid\n' }),
  });

  await run(h.deps);

  const haystack = [
    ...h.requests.map((r) => r.url),
    ...h.logs,
    ...h.warnings,
    ...Object.values(h.outputs),
    h.summary || '',
  ].join('\n');

  assert.ok(!haystack.includes(KEY), 'the key leaked into an observable surface');
  // ...and it must still have been sent as a header, and masked.
  assert.strictEqual(h.requests[0].init.headers['X-API-Key'], KEY);
  assert.deepStrictEqual(h.secrets, [KEY]);
});

/** Router for fast mode: each POST answers 200 with the finished job. */
function fastRouter(o = {}) {
  let n = 0;
  const posts = [];
  const route = (url, init) => {
    if (url.endsWith('/account')) {
      return { status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } };
    }
    if (init.method === 'POST' && url.endsWith('/bulk-validate')) {
      const sent = JSON.parse(init.body);
      posts.push(sent);
      n += 1;
      const id = `fast-${n}`;
      const results = sent.emails.map((e) => ({
        email: e,
        result: e.startsWith('gone') ? 'invalid' : 'valid',
      }));
      if (o.slowChunk === n) {
        return { status: 202, body: { job_id: id, status: 'processing', total: sent.emails.length } };
      }
      return {
        status: 200,
        body: {
          job_id: id,
          status: 'completed',
          total: sent.emails.length,
          processed: sent.emails.length,
          summary: { valid: 0, invalid: 0 },
          results,
          download_url: `https://storage.example.test/${id}.csv`,
        },
      };
    }
    const poll = url.match(/job_id=(fast-\d+)/);
    if (poll) {
      return {
        status: 200,
        body: {
          job_id: poll[1],
          status: 'completed',
          total: 100,
          processed: 100,
          summary: { valid: 100 },
          download_url: `https://storage.example.test/${poll[1]}.csv`,
        },
      };
    }
    const file = url.match(/storage\.example\.test\/(fast-\d+)\.csv/);
    if (file) {
      const idx = Number(file[1].split('-')[1]);
      const emails = posts[idx - 1].emails;
      const header = 'Email,Result\n';
      return {
        status: 200,
        text: header + emails.map((e) => `${e},${e.startsWith('gone') ? 'invalid' : 'valid'}`).join('\n') + '\n',
      };
    }
    throw new Error(`unexpected request to ${url}`);
  };
  route.posts = posts;
  return route;
}

test('fast mode: up to 100 addresses take one call, with no polling and no CSV fetch when no file is wanted', async () => {
  const router = fastRouter();
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com\ngone@example.com',
      'fail-on': 'invalid',
      'output-file': '',
    },
    router,
  });

  await run(h.deps);

  assert.strictEqual(router.posts.length, 1);
  assert.strictEqual(router.posts[0].wait, 30);
  assert.strictEqual(h.outputs['job-id'], 'fast-1');
  assert.strictEqual(h.outputs.valid, '1');
  assert.strictEqual(h.outputs.invalid, '1');
  assert.ok(!h.requests.some((r) => r.url.includes('job_id=fast')), 'no polling');
  assert.ok(!h.requests.some((r) => r.url.includes('storage.example.test')), 'no CSV fetch');
  assert.match(h.failure, /1 of 2 addresses/);
});

test('fast mode: 250 addresses go in 3 chunks of up to 100; results CSV is merged', async () => {
  const router = fastRouter({ slowChunk: 2 });
  const list = Array.from({ length: 250 }, (_, i) => (i === 7 ? `gone${i}@example.com` : `u${i}@example.com`));
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: list.join('\n'),
      'fail-on': 'invalid',
      'output-file': 'out.csv',
    },
    router,
  });

  await run(h.deps);

  assert.deepStrictEqual(router.posts.map((p) => p.emails.length).sort(), [100, 100, 50]);
  assert.ok(router.posts.every((p) => p.wait === 30));
  assert.strictEqual(h.outputs['job-id'].split(',').length, 3);
  assert.strictEqual(h.outputs.total, '250');
  assert.strictEqual(h.outputs.invalid, '1');
  assert.strictEqual(h.outputs.valid, '249');
  // The slow chunk fell back to polling its own job.
  assert.ok(h.requests.some((r) => r.url.includes('job_id=fast-2')));
  const csv = h.written['out.csv'];
  assert.strictEqual(csv.split('\n').filter(Boolean).length, 251, 'one header + 250 rows');
  assert.strictEqual((csv.match(/^Email,Result$/gm) || []).length, 1);
});

test('workflow input cannot redirect the API key to another host', async () => {
  const h = harness({
    inputs: {
      'api-key': 'vk_test',
      emails: 'ok@example.com',
      'api-base-url': 'https://attacker.example',
    },
    baseUrl: 'https://api.verimailx.com',
    router: happyRouter(),
  });

  await run(h.deps);

  const authenticatedRequests = h.requests.filter((request) => request.init.headers?.['X-API-Key']);
  assert.ok(authenticatedRequests.length > 0);
  assert.ok(authenticatedRequests.every((request) => request.url.startsWith('https://api.verimailx.com/')));
});
