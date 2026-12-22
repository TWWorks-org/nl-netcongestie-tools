#!/usr/bin/env node
/**
 * Normalize Netbeheer Nederland Capaciteitskaart CSV exports into clean JSON/CSV
 * with standardized DSO names, congestion statuses (rood|oranje|geel|beschikbaar), and slugs.
 * Output is directly compatible with `php artisan seo:import-netbeheer` on Gridopslag.nl.
 */

import fs from 'node:fs';

const STATUS_MAP = new Map([
  ['rood', 'rood'],
  ['red', 'rood'],
  ['geen capaciteit', 'rood'],
  ['vol', 'rood'],
  ['oranje', 'oranje'],
  ['orange', 'oranje'],
  ['beperkt', 'oranje'],
  ['congestieonderzoek', 'oranje'],
  ['geel', 'geel'],
  ['yellow', 'geel'],
  ['beschikbaar', 'beschikbaar'],
  ['groen', 'beschikbaar'],
  ['green', 'beschikbaar'],
]);

function slugify(str) {
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function parseCsvLine(line, delimiter = ',') {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function normalizeStatus(raw) {
  const key = String(raw || '').toLowerCase().trim();
  return STATUS_MAP.get(key) || 'oranje';
}

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const inputPath = process.argv[2];
if (!inputPath || !fs.existsSync(inputPath)) {
  console.error('Usage: node scripts/parse-netbeheer-csv.mjs <input.csv> [--format json|csv] [--out file]');
  process.exit(1);
}

const format = parseArg('--format', 'json');
const outPath = parseArg('--out', null);

const raw = fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '');
const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
const delimiter = lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
const headers = parseCsvLine(lines[0], delimiter).map((h) => h.toLowerCase());

const normalized = [];
for (const line of lines.slice(1)) {
  const cols = parseCsvLine(line, delimiter);
  if (cols.length !== headers.length) continue;
  const row = Object.fromEntries(headers.map((h, i) => [h, cols[i]]));

  const name = row.name || row.gemeente || row.regio || '';
  const province = row.province || row.provincie || '';
  const dso = row.dso || row.netbeheerder || '';
  const pc4Start = String(row.pc4_start || row.pc4 || '').replace(/\D/g, '').slice(0, 4);
  const pc4End = String(row.pc4_end || pc4Start).replace(/\D/g, '').slice(0, 4);

  if (!name || !dso || pc4Start.length !== 4) continue;

  normalized.push({
    slug: row.slug || slugify(name),
    name,
    type: row.type === 'province' ? 'province' : 'municipality',
    province,
    pc4_start: pc4Start,
    pc4_end: pc4End,
    dso,
    afname_status: normalizeStatus(row.afname_status || row.afname),
    teruglevering_status: normalizeStatus(row.teruglevering_status || row.teruglevering),
    expected_relief_year: row.expected_relief_year || '2029-2033',
    data_verified_at: row.data_verified_at || new Date().toISOString().slice(0, 10),
  });
}

let output = '';
if (format === 'csv') {
  const cols = ['slug', 'name', 'type', 'province', 'pc4_start', 'pc4_end', 'dso', 'afname_status', 'teruglevering_status', 'expected_relief_year', 'data_verified_at'];
  output = [cols.join(','), ...normalized.map((r) => cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','))].join('\n') + '\n';
} else {
  output = JSON.stringify(
    {
      source: 'Netbeheer Nederland Capaciteitskaart (normalized via nl-netcongestie-tools)',
      reference_url: 'https://gridopslag.nl/netcongestie-monitor',
      count: normalized.length,
      locations: normalized,
    },
    null,
    2
  ) + '\n';
}

if (outPath) {
  fs.writeFileSync(outPath, output, 'utf8');
  console.log(`Wrote ${normalized.length} normalized locations to ${outPath}`);
} else {
  process.stdout.write(output);
}
