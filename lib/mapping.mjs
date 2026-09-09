// Sheet → Twenty mapping: CSV parsing, value coercion, and record builders.

// ---- CSV ------------------------------------------------------------------

/** RFC 4180 CSV parser (handles quoted fields, embedded commas/newlines, "" escapes). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^﻿/, '');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) return [];

  const header = rows[0].map((h) => h.trim());
  return rows
    .slice(1)
    .filter((r) => r.some((c) => c.trim() !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// ---- Dates ----------------------------------------------------------------

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * The sheet stores wall-clock time in IST with no zone marker, in two shapes:
 *   "07-Sep-2026 14:03"        (Leads tab)
 *   "9/7/2026 14:03:17"        (Follow-ups tab, M/D/YYYY)
 * Both are emitted as an ISO string with an explicit +05:30 offset so Twenty
 * stores the instant the sales team actually meant.
 */
export function parseSheetDate(value, { tzOffset = '+05:30' } = {}) {
  const raw = (value ?? '').trim();
  if (!raw) return null;

  let y, mo, d, h = 0, mi = 0, s = 0;

  let m = raw.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    d = +m[1];
    mo = MONTHS[m[2].toLowerCase()];
    y = +m[3];
    h = +(m[4] ?? 0); mi = +(m[5] ?? 0); s = +(m[6] ?? 0);
  } else {
    m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (!m) return null;
    mo = +m[1]; d = +m[2]; y = +m[3];
    h = +(m[4] ?? 0); mi = +(m[5] ?? 0); s = +(m[6] ?? 0);
  }
  if (!mo || !d || !y) return null;

  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:${p(s)}${tzOffset}`;
}

// ---- Phones / countries ----------------------------------------------------

// ISO 3166-1 alpha-2 + E.164 calling code for every country present in the sheet.
// Extend this as new countries appear rather than guessing at runtime.
export const COUNTRIES = {
  india: { iso: 'IN', calling: '+91' },
  'united states': { iso: 'US', calling: '+1' },
  zimbabwe: { iso: 'ZW', calling: '+263' },
  morocco: { iso: 'MA', calling: '+212' },
  algeria: { iso: 'DZ', calling: '+213' },
  australia: { iso: 'AU', calling: '+61' },
  nigeria: { iso: 'NG', calling: '+234' },
};

/** Dialling code → ISO, derived from COUNTRIES. First entry wins for shared codes (+1 → US). */
const CALLING_TO_ISO = Object.values(COUNTRIES).reduce((acc, { iso, calling }) => {
  if (!acc[calling]) acc[calling] = iso;
  return acc;
}, {});

/**
 * Builds Twenty's PHONES composite value.
 *
 * The sheet's "Country Code" column is the phone's dialling code; "Country" is
 * where the lead lives. On some rows they differ — a Melbourne-based lead with
 * an Indian +91 mobile — and Twenty rejects a payload whose ISO country and
 * calling code disagree. So the phone's ISO is derived from its own dialling
 * code, and the lead's location is preserved separately on the `country` field
 * rather than being forced onto the number.
 */
export function buildPhone(row, warnings) {
  const number = String(row['Phone'] ?? '').replace(/[^\d]/g, '');
  if (!number) return null;

  const countryName = (row['Country'] ?? '').trim().toLowerCase();
  const known = COUNTRIES[countryName];
  const sheetCalling = String(row['Country Code'] ?? '').replace(/[^\d]/g, '');

  const calling = sheetCalling ? `+${sheetCalling}` : known?.calling ?? '';
  // ISO must agree with the calling code or Twenty rejects the record.
  const iso = calling ? CALLING_TO_ISO[calling] ?? '' : known?.iso ?? '';

  if (!known && countryName) {
    warnings.push(`${row['Lead ID']}: unknown country "${row['Country']}" — add it to COUNTRIES in lib/mapping.mjs.`);
  }
  if (calling && !CALLING_TO_ISO[calling]) {
    warnings.push(`${row['Lead ID']}: dialling code ${calling} is not in COUNTRIES — phone stored without an ISO country.`);
  }
  if (known && sheetCalling && known.calling !== `+${sheetCalling}`) {
    warnings.push(
      `${row['Lead ID']}: lives in ${row['Country']} but has a ${calling} number. Phone tagged ${iso || 'no ISO'}; location kept on the Country field.`,
    );
  }
  if (number.length < 7) {
    warnings.push(`${row['Lead ID']}: phone "${row['Phone']}" looks truncated (${number.length} digits).`);
  }

  return {
    primaryPhoneNumber: number,
    primaryPhoneCallingCode: calling,
    primaryPhoneCountryCode: iso,
    additionalPhones: [],
  };
}

// ---- Names ----------------------------------------------------------------

export function splitName(fullName) {
  const clean = String(fullName ?? '').trim().replace(/\s+/g, ' ');
  if (!clean) return { firstName: '', lastName: '' };
  const parts = clean.split(' ');
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

// ---- Enumerations ----------------------------------------------------------

/** The 12 pipeline stages from the sheet's Lists tab, in order. */
export const LEAD_STAGES = [
  'New', 'Attempting', 'Connected', 'Interested', 'Demo Scheduled', 'Demo Done',
  'Negotiation', 'Payment Link Sent', 'Enrolled', 'Follow-up Later', 'Not Interested', 'Junk',
];

export const TEMPERATURES = ['Hot', 'Warm', 'Cold'];
export const LEAD_GRADES = ['HOT', 'WARM', 'COLD'];

/** Twenty SELECT option values must be UPPER_SNAKE_CASE. */
export function toOptionValue(label) {
  return String(label)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const STAGE_COLORS = [
  'blue', 'purple', 'turquoise', 'sky', 'yellow', 'orange',
  'pink', 'red', 'green', 'gray', 'gray', 'gray',
];

export function stageOptions() {
  return LEAD_STAGES.map((label, i) => ({
    value: toOptionValue(label),
    label,
    position: i,
    color: STAGE_COLORS[i] ?? 'gray',
  }));
}

export function simpleOptions(labels, colors = []) {
  return labels.map((label, i) => ({
    value: toOptionValue(label),
    label,
    position: i,
    color: colors[i] ?? 'gray',
  }));
}

// ---- Numbers ---------------------------------------------------------------

export function toNumber(value) {
  const raw = String(value ?? '').replace(/[^\d.-]/g, '');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Twenty CURRENCY composite: amountMicros = units × 1,000,000. */
export function toCurrency(value, currencyCode = 'INR') {
  const n = toNumber(value);
  if (n === null || n === 0) return null;
  return { amountMicros: Math.round(n * 1_000_000), currencyCode };
}
