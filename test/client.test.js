import test from 'node:test';
import assert from 'node:assert';

import { VeriMailXClient, describeSubmitError } from '../src/client.js';

/**
 * Build a fetch stub that records calls and replies from a queue or a router.
 *
 * @param {(url: string, init: any) => {status:number, body?:any, text?:string}} router
 */
function stubFetch(router) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = router(String(url), init || {});
    const text = r.text != null ? r.text : JSON.stringify(r.body === undefined ? null : r.body);
    return {
      status: r.status,
      ok: r.status >= 200 && r.status < 300,
      text: async () => text,
    };
  };
  impl.calls = calls;
  return impl;
}

function makeClient(fetchImpl, apiKey = 'vk_test_key') {
  return new VeriMailXClient({
    apiKey,
    baseUrl: 'https://api.example.test',
    fetchImpl,
  });
}

test('the API key travels in X-API-Key and never in the URL', async () => {
  const f = stubFetch(() => ({ status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } }));
  await makeClient(f, 'vk_super_secret').verifyKey();

  assert.strictEqual(f.calls.length, 1);
  assert.ok(!f.calls[0].url.includes('vk_super_secret'), 'key must not be in the URL');
  assert.strictEqual(f.calls[0].init.headers['X-API-Key'], 'vk_super_secret');
  assert.match(f.calls[0].init.headers['User-Agent'], /^verimailx-github-action\//);
});

test('verifyKey uses GET /account and accepts an account with zero credits', async () => {
  const f = stubFetch((url, init) => {
    assert.match(url, /\/account$/);
    assert.equal(init.method, "GET");
    return { status: 200, body: { ok: true, plan: 'free', credits_remaining: 0 } };
  });
  await assert.doesNotReject(() => makeClient(f).verifyKey());
});

test('verifyKey turns a 401 into an actionable error without leaking the key', async () => {
  const f = stubFetch(() => ({
    status: 401,
    body: { error: 'Invalid API key', code: 'INVALID_API_KEY' },
  }));
  await assert.rejects(
    () => makeClient(f, 'vk_leak_me').verifyKey(),
    (err) => {
      assert.match(err.message, /rejected the API key/);
      assert.match(err.message, /INVALID_API_KEY/);
      assert.ok(!err.message.includes('vk_leak_me'));
      return true;
    }
  );
});

test('verifyKey reports an unexpected status rather than guessing', async () => {
  const f = stubFetch(() => ({ status: 503, body: { error: 'maintenance' } }));
  await assert.rejects(() => makeClient(f).verifyKey(), /HTTP 503.*maintenance/);
});

test('submitBulk posts the addresses and returns the job id', async () => {
  const f = stubFetch((url, init) => {
    assert.strictEqual(init.method, 'POST');
    assert.match(url, /\/bulk-validate$/);
    assert.deepStrictEqual(JSON.parse(init.body), {
      emails: ['a@x.com', 'b@y.com'],
    });
    return {
      status: 202,
      body: { job_id: 'abc-123', status: 'processing', total: 2, credits_used: 2 },
    };
  });

  const out = await makeClient(f).submitBulk(['a@x.com', 'b@y.com']);
  assert.deepStrictEqual(out, { jobId: 'abc-123', total: 2, creditsUsed: 2, job: null });
});

test('submitBulk with wait sends wait (capped at 30) and returns the completed job on 200', async () => {
  const done = {
    job_id: 'fast-1',
    status: 'completed',
    total: 1,
    credits_used: 1,
    results: [{ email: 'a@x.com', result: 'valid' }],
  };
  const f = stubFetch((url, init) => {
    assert.deepStrictEqual(JSON.parse(init.body), { emails: ['a@x.com'], wait: 30 });
    return { status: 200, body: done };
  });
  const out = await makeClient(f).submitBulk(['a@x.com'], { wait: 45 });
  assert.strictEqual(out.jobId, 'fast-1');
  assert.deepStrictEqual(out.job, done);
});

test('submitBulk never sends wait for more than 100 addresses', async () => {
  const many = Array.from({ length: 101 }, (_, i) => `u${i}@x.com`);
  const f = stubFetch((url, init) => {
    assert.ok(!('wait' in JSON.parse(init.body)));
    return { status: 202, body: { job_id: 'big', status: 'processing', total: 101 } };
  });
  const out = await makeClient(f).submitBulk(many, { wait: 30 });
  assert.strictEqual(out.job, null);
});

test('submitBulk errors when the server returns no job_id', async () => {
  const f = stubFetch(() => ({ status: 202, body: { status: 'processing' } }));
  await assert.rejects(() => makeClient(f).submitBulk(['a@x.com']), /no job_id/);
});

test('submitBulk surfaces the plan limit from a 400', async () => {
  const f = stubFetch(() => ({
    status: 400,
    body: { error: 'Too many emails', limit: 100 },
  }));
  await assert.rejects(
    () => makeClient(f).submitBulk(new Array(150).fill('a@x.com')),
    /at most 100 per bulk request/
  );
});

test('describeSubmitError explains each documented failure', () => {
  assert.match(describeSubmitError(402, { error: 'no credits' }, 5), /Not enough VeriMailX credits for 5/);
  assert.match(describeSubmitError(429, {}, 5), /reset at 00:00 UTC/i);
  assert.match(describeSubmitError(401, {}, 5), /rejected the API key/);
  assert.match(describeSubmitError(500, { error: 'boom' }, 5), /HTTP 500.*boom/);
  assert.match(describeSubmitError(400, {}, 5), /rejected the request \(400\)/);
});

test('getJob returns the status body and maps 404 and 401', async () => {
  const ok = stubFetch(() => ({ status: 200, body: { job_id: 'j', status: 'processing' } }));
  assert.strictEqual((await makeClient(ok).getJob('j')).status, 'processing');

  const missing = stubFetch(() => ({ status: 404, body: { error: 'Job not found' } }));
  await assert.rejects(() => makeClient(missing).getJob('j'), /job j not found/);

  const unauth = stubFetch(() => ({ status: 401, body: {} }));
  await assert.rejects(() => makeClient(unauth).getJob('j'), /rejected the API key/);
});

test('getJob URL-encodes the job id', async () => {
  const f = stubFetch(() => ({ status: 200, body: { status: 'completed' } }));
  await makeClient(f).getJob('a b/c');
  assert.match(f.calls[0].url, /job_id=a%20b%2Fc$/);
});

test('downloadResults does not send the API key to the signed URL', async () => {
  const f = stubFetch(() => ({ status: 200, text: 'Email,Result\na@x.com,valid\n' }));
  const text = await makeClient(f, 'vk_secret').downloadResults(
    'https://storage.example.test/signed.csv?sig=xyz'
  );

  assert.match(text, /a@x\.com,valid/);
  const headers = f.calls[0].init.headers;
  assert.ok(!('X-API-Key' in headers), 'must not attach the key to a signed URL');
  assert.match(headers['User-Agent'], /^verimailx-github-action\//);
});

test('downloadResults explains an expired signed link', async () => {
  const f = stubFetch(() => ({ status: 403, text: 'expired' }));
  await assert.rejects(
    () => makeClient(f).downloadResults('https://storage.example.test/x.csv'),
    /expire one hour after/
  );
});

test('a network failure is reported with the route, not the key', async () => {
  const boom = async () => {
    throw new Error('ECONNRESET');
  };
  await assert.rejects(
    () => makeClient(boom, 'vk_hidden').verifyKey(),
    (err) => {
      assert.match(err.message, /failed: ECONNRESET/);
      assert.ok(!err.message.includes('vk_hidden'));
      return true;
    }
  );
});

test('the constructor rejects a missing key', () => {
  assert.throws(() => new VeriMailXClient({}), /requires an apiKey/);
});
