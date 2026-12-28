import test from 'node:test';
import assert from 'node:assert';

import {
  parseFailOn,
  parseApiKey,
  parseNumber,
  looksLikeEmail,
  dedupe,
} from '../src/inputs.js';
import { normaliseCounts, countFailures, renderSummary } from '../src/summary.js';

test('parseFailOn accepts the three documented settings', () => {
  assert.deepStrictEqual(parseFailOn('invalid'), ['invalid']);
  assert.deepStrictEqual(parseFailOn('invalid,risky'), ['invalid', 'risky']);
  assert.deepStrictEqual(parseFailOn('none'), []);
});

test('parseFailOn tolerates spacing, case and duplicates', () => {
  assert.deepStrictEqual(parseFailOn(' Invalid , RISKY , invalid '), ['invalid', 'risky']);
});

test('parseFailOn treats an empty value as none', () => {
  assert.deepStrictEqual(parseFailOn(''), []);
  assert.deepStrictEqual(parseFailOn(undefined), []);
});

test('parseFailOn rejects unknown verdicts and none-plus-others', () => {
  assert.throws(() => parseFailOn('bogus'), /unsupported verdict/);
  assert.throws(() => parseFailOn('none,invalid'), /cannot combine/);
});

test('parseApiKey requires a vk_ prefix and never echoes the key', () => {
  assert.strictEqual(parseApiKey('  vk_abc123  '), 'vk_abc123');
  assert.throws(() => parseApiKey(''), /required/);
  try {
    parseApiKey('sk_secret_value_12345');
    assert.fail('expected a throw');
  } catch (err) {
    assert.match(err.message, /start with "vk_"/);
    assert.ok(
      !err.message.includes('sk_secret_value_12345'),
      'the rejected key must not appear in the error message'
    );
  }
});

test('parseNumber clamps to the allowed range and falls back when empty', () => {
  const o = { name: 'timeout-minutes', fallback: 30, min: 1, max: 360 };
  assert.strictEqual(parseNumber('', o), 30);
  assert.strictEqual(parseNumber('5', o), 5);
  assert.strictEqual(parseNumber('0', o), 1);
  assert.strictEqual(parseNumber('9999', o), 360);
  assert.throws(() => parseNumber('soon', o), /must be a number/);
});

test('looksLikeEmail screens obvious non-addresses only', () => {
  assert.ok(looksLikeEmail('a@example.com'));
  assert.ok(looksLikeEmail('first.last+tag@sub.example.co.uk'));
  assert.ok(!looksLikeEmail('not-an-email'));
  assert.ok(!looksLikeEmail('a@b'));
  assert.ok(!looksLikeEmail('a@@b.com'));
  assert.ok(!looksLikeEmail('@example.com'));
  assert.ok(!looksLikeEmail('a@example.com extra'));
  assert.ok(!looksLikeEmail(''));
});

test('dedupe is case-insensitive and keeps first-seen order and casing', () => {
  assert.deepStrictEqual(dedupe(['B@x.com', 'a@x.com', 'b@X.com', ' a@x.com ']), [
    'B@x.com',
    'a@x.com',
  ]);
});

test('normaliseCounts merges unknown into unresolved', () => {
  assert.deepStrictEqual(
    normaliseCounts({ valid: 3, invalid: 1, risky: 2, unknown: 1, unresolved: 2, role: 5 }),
    { valid: 3, invalid: 1, risky: 2, unresolved: 3 }
  );
});

test('normaliseCounts copes with a null summary', () => {
  assert.deepStrictEqual(normaliseCounts(null), {
    valid: 0,
    invalid: 0,
    risky: 0,
    unresolved: 0,
  });
});

test('countFailures sums only the selected verdicts', () => {
  const counts = { valid: 10, invalid: 3, risky: 4, unresolved: 7 };
  assert.strictEqual(countFailures(counts, ['invalid']), 3);
  assert.strictEqual(countFailures(counts, ['invalid', 'risky']), 7);
  assert.strictEqual(countFailures(counts, []), 0);
});

test('renderSummary produces a table and never promises certainty', () => {
  const md = renderSummary({
    jobId: 'job-1',
    total: 4,
    counts: { valid: 2, invalid: 1, risky: 1, unresolved: 0 },
    failOn: ['invalid'],
    failedCount: 1,
    resultsPath: 'results.csv',
    countsFromCsv: true,
  });
  assert.match(md, /\| Result \| Count \| Share \| Meaning \|/);
  assert.match(md, /job `job-1`/);
  assert.match(md, /results\.csv/);
  assert.match(md, /not guarantees/);
  assert.ok(!/100% accurate/i.test(md));
});

test('renderSummary accounts for rows with no verdict', () => {
  const md = renderSummary({
    jobId: 'j',
    total: 10,
    counts: { valid: 2, invalid: 1, risky: 1, unresolved: 0 },
    failOn: [],
    failedCount: 0,
    resultsPath: '',
    countsFromCsv: false,
  });
  assert.match(md, /Not reported \| 6 /);
  assert.match(md, /never fails the build/);
});
