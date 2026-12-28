const VERDICTS = ['valid', 'invalid', 'risky', 'unresolved'];

/**
 * Parse and validate the `fail-on` input.
 *
 * @param {string} raw
 * @returns {string[]} verdicts that should fail the step (possibly empty)
 */
function parseFailOn(raw) {
  const spec = String(raw == null ? '' : raw).trim().toLowerCase();

  if (spec === '' || spec === 'none') {
    return [];
  }

  const parts = spec
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');

  if (parts.includes('none')) {
    throw new Error(
      '`fail-on` cannot combine `none` with other verdicts; use `none` on its own'
    );
  }

  const unknown = parts.filter((p) => !VERDICTS.includes(p));
  if (unknown.length > 0) {
    throw new Error(
      `\`fail-on\` contains unsupported verdict(s): ${unknown.join(', ')}. ` +
        `Supported: ${VERDICTS.join(', ')}, or none.`
    );
  }

  return [...new Set(parts)];
}

/**
 * Validate the shape of an API key without revealing it.
 *
 * @param {string} raw
 * @returns {string}
 */
function parseApiKey(raw) {
  const key = String(raw == null ? '' : raw).trim();
  if (key === '') {
    throw new Error(
      '`api-key` is required. Store your VeriMailX key as an encrypted secret ' +
        'and pass it as ${{ secrets.VERIMAILX_API_KEY }}.'
    );
  }
  if (!key.startsWith('vk_')) {
    throw new Error(
      '`api-key` does not look like a VeriMailX key: keys start with "vk_". ' +
        'Check that the secret is set and not empty. (The key itself is never logged.)'
    );
  }
  return key;
}

/**
 * Clamp a numeric input, falling back to a default when unparseable.
 *
 * @param {string} raw
 * @param {{name: string, fallback: number, min: number, max?: number}} opts
 * @returns {number}
 */
function parseNumber(raw, opts) {
  const text = String(raw == null ? '' : raw).trim();
  if (text === '') {
    return opts.fallback;
  }
  const n = Number(text);
  if (!Number.isFinite(n)) {
    throw new Error(`\`${opts.name}\` must be a number, got ${JSON.stringify(text)}`);
  }
  let v = n;
  if (v < opts.min) {
    v = opts.min;
  }
  if (opts.max != null && v > opts.max) {
    v = opts.max;
  }
  return v;
}

/**
 * Light syntactic screen so an obviously malformed line does not burn a credit.
 * This is deliberately permissive: the API is the authority on validity.
 *
 * @param {string} email
 * @returns {boolean}
 */
function looksLikeEmail(email) {
  if (typeof email !== 'string') {
    return false;
  }
  const v = email.trim();
  if (v === '' || v.length > 320 || /\s/.test(v)) {
    return false;
  }
  const at = v.indexOf('@');
  if (at <= 0 || at !== v.lastIndexOf('@') || at === v.length - 1) {
    return false;
  }
  const domain = v.slice(at + 1);
  return domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
}

/**
 * De-duplicate case-insensitively while preserving first-seen order and casing.
 *
 * @param {string[]} emails
 * @returns {string[]}
 */
function dedupe(emails) {
  const seen = new Set();
  const out = [];
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (k === '' || seen.has(k)) {
      continue;
    }
    seen.add(k);
    out.push(e.trim());
  }
  return out;
}

export {
  VERDICTS,
  parseFailOn,
  parseApiKey,
  parseNumber,
  looksLikeEmail,
  dedupe,
};
