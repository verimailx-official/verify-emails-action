/**
 * Minimal RFC 4180 CSV parser. Handles quoted fields, embedded commas,
 * embedded newlines, doubled quotes, and CRLF or LF line endings.
 *
 * @param {string} text
 * @returns {string[][]} rows of fields
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let sawAnyChar = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      sawAnyChar = true;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      sawAnyChar = true;
      continue;
    }

    if (ch === '\r') {
      // Swallow; the \n branch terminates the row.
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      sawAnyChar = false;
      continue;
    }

    field += ch;
    sawAnyChar = true;
  }

  if (sawAnyChar || field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * Pick the column index holding email addresses.
 *
 * @param {string[]} header
 * @param {string} column header name or zero-based index; '' means auto-detect
 * @returns {number}
 */
function resolveEmailColumn(header, column) {
  const spec = (column || '').trim();

  if (spec !== '') {
    if (/^\d+$/.test(spec)) {
      const idx = Number.parseInt(spec, 10);
      if (idx < 0 || idx >= header.length) {
        throw new Error(
          `column index ${idx} is out of range for a file with ${header.length} column(s)`
        );
      }
      return idx;
    }
    const wanted = spec.toLowerCase();
    const idx = header.findIndex((h) => h.trim().toLowerCase() === wanted);
    if (idx === -1) {
      throw new Error(
        `column "${spec}" not found. Available columns: ${header
          .map((h) => JSON.stringify(h.trim()))
          .join(', ')}`
      );
    }
    return idx;
  }

  const auto = header.findIndex((h) => /e-?mail/i.test(h.trim()));
  return auto === -1 ? 0 : auto;
}

/**
 * Extract addresses from the text of a CSV or TXT file.
 *
 * @param {string} text raw file contents
 * @param {string} filename used only to decide csv vs txt
 * @param {string} column column selector for CSV files
 * @returns {string[]}
 */
function extractEmails(text, filename, column) {
  const isCsv = /\.csv$/i.test(filename);

  if (!isCsv) {
    return splitEmailList(text);
  }

  const rows = parseCsv(text).filter((r) => r.some((f) => f.trim() !== ''));
  if (rows.length === 0) {
    return [];
  }

  const header = rows[0];
  const headerLooksLikeHeader = !header.some((f) => f.includes('@'));
  const idx = resolveEmailColumn(header, column);
  const dataRows = headerLooksLikeHeader ? rows.slice(1) : rows;

  const out = [];
  for (const r of dataRows) {
    const value = (r[idx] || '').trim();
    if (value !== '') {
      out.push(value);
    }
  }
  return out;
}

/**
 * Split a newline-separated list, dropping blanks and # comments.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitEmailList(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * Count results by verdict from a VeriMailX results CSV.
 * Returns null when no `Result` column is present.
 *
 * @param {string} text
 * @returns {Record<string, number>|null}
 */
function countResultsCsv(text) {
  const rows = parseCsv(text).filter((r) => r.some((f) => f.trim() !== ''));
  if (rows.length < 1) {
    return null;
  }
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = header.indexOf('result');
  if (idx === -1) {
    return null;
  }

  /** @type {Record<string, number>} */
  const counts = {};
  for (const r of rows.slice(1)) {
    const verdict = (r[idx] || '').trim().toLowerCase();
    if (verdict === '') {
      continue;
    }
    counts[verdict] = (counts[verdict] || 0) + 1;
  }
  return counts;
}

export {
  parseCsv,
  resolveEmailColumn,
  extractEmails,
  splitEmailList,
  countResultsCsv,
};
