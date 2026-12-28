import test from 'node:test';
import assert from 'node:assert';

import {
  parseCsv,
  resolveEmailColumn,
  extractEmails,
  splitEmailList,
  countResultsCsv,
} from '../src/csv.js';

test('parseCsv handles quotes, embedded commas and CRLF', () => {
  const text = 'a,b\r\n"x,1","he said ""hi"""\r\nplain,2\r\n';
  assert.deepStrictEqual(parseCsv(text), [
    ['a', 'b'],
    ['x,1', 'he said "hi"'],
    ['plain', '2'],
  ]);
});

test('parseCsv handles a newline inside a quoted field', () => {
  assert.deepStrictEqual(parseCsv('a,b\n"line1\nline2",2\n'), [
    ['a', 'b'],
    ['line1\nline2', '2'],
  ]);
});

test('parseCsv keeps a trailing row without a newline', () => {
  assert.deepStrictEqual(parseCsv('a,b\n1,2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('parseCsv preserves trailing empty fields', () => {
  assert.deepStrictEqual(parseCsv('a,b,\n'), [['a', 'b', '']]);
});

test('resolveEmailColumn auto-detects an email header', () => {
  assert.strictEqual(resolveEmailColumn(['Name', 'E-Mail', 'Company'], ''), 1);
  assert.strictEqual(resolveEmailColumn(['name', 'email'], ''), 1);
});

test('resolveEmailColumn falls back to column 0 when nothing matches', () => {
  assert.strictEqual(resolveEmailColumn(['a', 'b'], ''), 0);
});

test('resolveEmailColumn accepts a name or a numeric index', () => {
  assert.strictEqual(resolveEmailColumn(['Name', 'Contact'], 'contact'), 1);
  assert.strictEqual(resolveEmailColumn(['Name', 'Contact'], '0'), 0);
});

test('resolveEmailColumn rejects an unknown name and an out-of-range index', () => {
  assert.throws(() => resolveEmailColumn(['a', 'b'], 'nope'), /not found/);
  assert.throws(() => resolveEmailColumn(['a', 'b'], '7'), /out of range/);
});

test('extractEmails reads a CSV with a header', () => {
  const csv = 'name,email\nAda,ada@example.com\nAlan,alan@example.com\n';
  assert.deepStrictEqual(extractEmails(csv, 'list.csv', ''), [
    'ada@example.com',
    'alan@example.com',
  ]);
});

test('extractEmails keeps row 1 when the CSV has no header', () => {
  const csv = 'ada@example.com\nalan@example.com\n';
  assert.deepStrictEqual(extractEmails(csv, 'list.csv', ''), [
    'ada@example.com',
    'alan@example.com',
  ]);
});

test('extractEmails honours an explicit column over auto-detection', () => {
  const csv = 'email,backup_email\na@x.com,b@y.com\n';
  assert.deepStrictEqual(extractEmails(csv, 'l.csv', 'backup_email'), ['b@y.com']);
});

test('extractEmails treats a .txt file as one address per line', () => {
  const txt = 'a@x.com\n\n# comment\nb@y.com\n';
  assert.deepStrictEqual(extractEmails(txt, 'list.txt', ''), ['a@x.com', 'b@y.com']);
});

test('extractEmails skips blank cells', () => {
  const csv = 'email\na@x.com\n\nb@y.com\n';
  assert.deepStrictEqual(extractEmails(csv, 'l.csv', ''), ['a@x.com', 'b@y.com']);
});

test('splitEmailList drops blanks and comments and trims', () => {
  assert.deepStrictEqual(
    splitEmailList('  a@x.com \n\n#note\n b@y.com\n'),
    ['a@x.com', 'b@y.com']
  );
});

test('countResultsCsv tallies the Result column case-insensitively', () => {
  const csv =
    'Email,Result,Catch-All\n' +
    'a@x.com,valid,no\n' +
    'b@x.com,Invalid,no\n' +
    'c@x.com,risky,yes\n' +
    'd@x.com,unresolved,\n' +
    'e@x.com,valid,no\n';
  assert.deepStrictEqual(countResultsCsv(csv), {
    valid: 2,
    invalid: 1,
    risky: 1,
    unresolved: 1,
  });
});

test('countResultsCsv returns null without a Result column', () => {
  assert.strictEqual(countResultsCsv('Email,Score\na@x.com,90\n'), null);
});
