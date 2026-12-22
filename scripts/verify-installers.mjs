#!/usr/bin/env node
/**
 * Live-verify Dutch B2B battery installer websites for HTTP 200 status, valid DNS MX records,
 * and commercial BESS keywords (Alfen, Victron, Huawei, AlphaESS, Sigenergy, PGS 37, peak shaving).
 * Output CSV is compatible with `php artisan seo:import-installers` on Gridopslag.nl.
 */

import dns from 'node:dns/promises';
import fs from 'node:fs';

const BRANDS = ['Alfen', 'Victron', 'Huawei', 'Solis', 'AlphaESS', 'Sigenergy', 'Dyness', 'Sungrow', 'BYD', 'SMA', 'Tesla'];
const SIGNALS = ['netcongestie', 'peak shaving', 'peakshaving', 'pgs 37', 'pgs37', 'grootverbruik', 'bess', 'zakelijke batterij'];

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

async function checkSite(company, rawUrl) {
  const url = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
  const host = new URL(url).hostname;
  let httpStatus = 0;
  let mxOk = false;
  let foundBrands = [];
  let foundSignals = [];

  try {
    const mx = await dns.resolveMx(host.replace(/^www\./, ''));
    mxOk = Array.isArray(mx) && mx.length > 0;
  } catch {
    mxOk = false;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'nl-netcongestie-tools/1.0 (+https://gridopslag.nl/installateurs)' } });
    clearTimeout(timer);
    httpStatus = res.status;
    if (res.ok) {
      const html = (await res.text()).toLowerCase();
      foundBrands = BRANDS.filter((b) => html.includes(b.toLowerCase()));
      foundSignals = SIGNALS.filter((s) => html.includes(s));
    }
  } catch {
    httpStatus = 0;
  }

  const evidence = [...foundBrands, ...foundSignals].join(', ');
  return {
    company,
    url,
    http_status: httpStatus,
    mx_valid: mxOk,
    evidence: evidence ? `${evidence} on ${host}` : `Live checked on ${host}`,
    verified_at: new Date().toISOString().slice(0, 10),
  };
}

const inputPath = process.argv[2];
if (!inputPath || !fs.existsSync(inputPath)) {
  console.error('Usage: node scripts/verify-installers.mjs <installers.csv> [--out verified.csv]');
  process.exit(1);
}

const outPath = parseArg('--out', null);
const lines = fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
const headers = lines[0].split(',').map((h) => h.replace(/^"|"$/g, '').trim().toLowerCase());
const companyIdx = headers.indexOf('company') !== -1 ? headers.indexOf('company') : headers.indexOf('name');
const urlIdx = headers.indexOf('url') !== -1 ? headers.indexOf('url') : headers.indexOf('website_url');

if (companyIdx === -1 || urlIdx === -1) {
  console.error('CSV must contain company/name and url/website_url columns.');
  process.exit(1);
}

const results = [];
for (const line of lines.slice(1)) {
  const cols = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
  const company = cols[companyIdx];
  const url = cols[urlIdx];
  if (!company || !url) continue;
  results.push(await checkSite(company, url));
}

const csvCols = ['company', 'url', 'http_status', 'mx_valid', 'evidence', 'verified_at'];
const csvOut = [csvCols.join(','), ...results.map((r) => csvCols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','))].join('\n') + '\n';

if (outPath) {
  fs.writeFileSync(outPath, csvOut, 'utf8');
  console.log(`Verified ${results.length} installers -> ${outPath}`);
} else {
  process.stdout.write(csvOut);
}
