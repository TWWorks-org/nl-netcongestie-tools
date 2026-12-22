#!/usr/bin/env node
/**
 * Weekly Dutch LFP Battery Hardware SKU Price Monitor (WAP-gated).
 *
 * Fetches structured JSON-LD Product/Offer prices from verified Dutch webshop SKUs,
 * normalizes 21% BTW -> EUR excl. btw per kWh, validates against sanity & WoW drift
 * circuit breakers, and atomically writes:
 *   - data/bess-sku-index-latest.json
 *   - updates hardware_sku_index + verified_at in reference/bess-catalog.json
 *
 * Zero dependencies (Node >= 18). Maintained by https://gridopslag.nl (TW Works).
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')), '..');
const OUT_INDEX_PATH = path.join(ROOT, 'data', 'bess-sku-index-latest.json');
const HISTORY_DIR = path.join(ROOT, 'data', 'bess-sku-history');
const CATALOG_PATH = path.join(ROOT, 'reference', 'bess-catalog.json');

const FORCE = process.argv.includes('--force');
const MIN_VALID_SKUS = 3;
const MIN_EUR_PER_KWH = 80;
const MAX_EUR_PER_KWH = 900;
const MAX_WOW_DRIFT_PCT = 25;
const NL_VAT_RATE = 0.21;

const TRACKED_SKUS = [
  {
    id: 'byd-hvm-2208',
    brand: 'BYD',
    model: 'Battery-Box HVM+ 22.08 kWh',
    kwh: 22.08,
    vat_included: true,
    url: 'https://www.solar-outlet.nl/byd-battery-box-hvm-2208-kwh.html',
  },
  {
    id: 'byd-hvm-1932',
    brand: 'BYD',
    model: 'Battery-Box HVM+ 19.32 kWh',
    kwh: 19.32,
    vat_included: true,
    url: 'https://www.solar-outlet.nl/byd-battery-box-hvm-1932-kwh.html',
  },
  {
    id: 'byd-hvm-1656',
    brand: 'BYD',
    model: 'Battery-Box HVM+ 16.56 kWh',
    kwh: 16.56,
    vat_included: true,
    url: 'https://www.solar-outlet.nl/byd-battery-box-hvm-1656-kwh.html',
  },
  {
    id: 'byd-hvb-1180',
    brand: 'BYD',
    model: 'Battery-Box HVB 11.8 kWh',
    kwh: 11.8,
    vat_included: true,
    url: 'https://www.solar-outlet.nl/byd-battery-box-hvb-118-kwh-hoogspanningsbatterij.html',
  },
  {
    id: 'pylontech-force-h2-1421',
    brand: 'Pylontech',
    model: 'Force H2 14.21 kWh HV',
    kwh: 14.21,
    vat_included: true,
    url: 'https://www.solar-outlet.nl/pylontech-force-h2-1421-kwh-thuisbatterij-hoogspan.html',
  },
];

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function extractJsonLdProductPrice(html) {
  const scripts = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  for (const raw of scripts) {
    try {
      const parsed = JSON.parse(raw);
      const nodes = Array.isArray(parsed) ? parsed : (parsed['@graph'] ?? [parsed]);
      for (const node of nodes) {
        const type = node?.['@type'];
        const isProduct = type === 'Product' || (Array.isArray(type) && type.includes('Product'));
        if (!isProduct) continue;
        const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
        const priceRaw = offer?.price ?? offer?.lowPrice ?? offer?.priceSpecification?.price;
        const price = Number(String(priceRaw ?? '').replace(',', '.'));
        if (Number.isFinite(price) && price > 0) {
          return {
            name: String(node.name ?? ''),
            price_raw: price,
            currency: String(offer?.priceCurrency ?? 'EUR'),
          };
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function loadHistorySnapshots() {
  if (!fs.existsSync(HISTORY_DIR)) return [];
  return fs
    .readdirSync(HISTORY_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .map((f) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, f), 'utf8'));
        const med = parsed?.summary?.median_eur_per_kwh_excl_btw;
        if (typeof med === 'number' && med > 0) {
          return { date: f.slice(0, 10), median: med };
        }
      } catch {
        // Ignore corrupted history file.
      }
      return null;
    })
    .filter(Boolean);
}

function computeRollingDelta(history, currentDate, currentMedian, minDaysBack) {
  const currentMs = Date.parse(`${currentDate}T00:00:00Z`);
  const eligible = history.filter((h) => {
    const diffDays = (currentMs - Date.parse(`${h.date}T00:00:00Z`)) / 86400000;
    return diffDays >= minDaysBack;
  });
  if (eligible.length === 0) {
    return {
      has_baseline: false,
      baseline_date: null,
      baseline_median_eur_per_kwh_excl_btw: null,
      delta_eur_per_kwh: null,
      delta_pct: null,
    };
  }
  const base = eligible[eligible.length - 1];
  const deltaEur = Number((currentMedian - base.median).toFixed(2));
  const deltaPct = Number((((currentMedian - base.median) / base.median) * 100).toFixed(2));
  return {
    has_baseline: true,
    baseline_date: base.date,
    baseline_median_eur_per_kwh_excl_btw: base.median,
    delta_eur_per_kwh: deltaEur,
    delta_pct: deltaPct,
  };
}

async function main() {
  const observedAt = new Date().toISOString().slice(0, 10);
  const observations = [];
  const errors = [];

  for (const sku of TRACKED_SKUS) {
    try {
      const res = await fetch(sku.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GridopslagSkuMonitor/1.0; +https://gridopslag.nl)' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        errors.push(`${sku.id}: HTTP ${res.status}`);
        continue;
      }
      const html = await res.text();
      const extracted = extractJsonLdProductPrice(html);
      if (!extracted) {
        errors.push(`${sku.id}: no JSON-LD Product price found`);
        continue;
      }
      if (extracted.currency !== 'EUR') {
        errors.push(`${sku.id}: unexpected currency ${extracted.currency}`);
        continue;
      }

      const priceExclBtw = sku.vat_included ? extracted.price_raw / (1 + NL_VAT_RATE) : extracted.price_raw;
      const eurPerKwh = priceExclBtw / sku.kwh;

      if (eurPerKwh < MIN_EUR_PER_KWH || eurPerKwh > MAX_EUR_PER_KWH) {
        errors.push(`${sku.id}: WAP bound failure (${eurPerKwh.toFixed(2)} EUR/kWh outside [${MIN_EUR_PER_KWH}, ${MAX_EUR_PER_KWH}])`);
        continue;
      }

      observations.push({
        id: sku.id,
        brand: sku.brand,
        model: sku.model,
        kwh: sku.kwh,
        price_raw_eur: Number(extracted.price_raw.toFixed(2)),
        vat_included: sku.vat_included,
        price_excl_btw_eur: Number(priceExclBtw.toFixed(2)),
        eur_per_kwh_excl_btw: Number(eurPerKwh.toFixed(2)),
        url: sku.url,
        observed_at: observedAt,
      });
    } catch (err) {
      errors.push(`${sku.id}: ${err.message}`);
    }
  }

  if (observations.length < MIN_VALID_SKUS) {
    console.error(`WAP circuit breaker: only ${observations.length}/${TRACKED_SKUS.length} valid SKUs (min ${MIN_VALID_SKUS}). Errors:`, errors);
    process.exit(1);
  }

  const perKwhValues = observations.map((o) => o.eur_per_kwh_excl_btw);
  const medianPerKwh = Number(median(perKwhValues).toFixed(2));
  const minPerKwh = Number(Math.min(...perKwhValues).toFixed(2));
  const maxPerKwh = Number(Math.max(...perKwhValues).toFixed(2));

  let previousMedian = null;
  let wowPct = null;
  if (fs.existsSync(OUT_INDEX_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_INDEX_PATH, 'utf8'));
      if (typeof prev?.summary?.median_eur_per_kwh_excl_btw === 'number' && prev.summary.median_eur_per_kwh_excl_btw > 0) {
        previousMedian = prev.summary.median_eur_per_kwh_excl_btw;
        wowPct = Number((((medianPerKwh - previousMedian) / previousMedian) * 100).toFixed(2));
        if (!FORCE && Math.abs(wowPct) > MAX_WOW_DRIFT_PCT) {
          console.error(`WAP circuit breaker: median EUR/kWh drifted ${wowPct}% (${previousMedian} -> ${medianPerKwh}), exceeds +/-${MAX_WOW_DRIFT_PCT}%.`);
          process.exit(1);
        }
      }
    } catch {
      // Ignore unreadable prior file.
    }
  }

  const priorHistory = loadHistorySnapshots().filter((h) => h.date !== observedAt);
  const rolling30d = computeRollingDelta(priorHistory, observedAt, medianPerKwh, 25);
  const rolling90d = computeRollingDelta(priorHistory, observedAt, medianPerKwh, 80);

  const snapshot = {
    schema_version: 1,
    observed_at: observedAt,
    methodology: 'NL HV LFP hardware-only SKU index (excl. 21% BTW, excl. inverter/EMS/installation), extracted from public JSON-LD Product offers.',
    history_snapshots_count: priorHistory.length + 1,
    summary: {
      observed_skus: observations.length,
      tracked_skus: TRACKED_SKUS.length,
      median_eur_per_kwh_excl_btw: medianPerKwh,
      min_eur_per_kwh_excl_btw: minPerKwh,
      max_eur_per_kwh_excl_btw: maxPerKwh,
      previous_median_eur_per_kwh_excl_btw: previousMedian,
      wow_pct: wowPct,
      rolling_30d: rolling30d,
      rolling_90d: rolling90d,
    },
    observations,
    errors,
  };

  atomicWrite(OUT_INDEX_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
  atomicWrite(path.join(HISTORY_DIR, `${observedAt}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);

  if (fs.existsSync(CATALOG_PATH)) {
    const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    catalog.verified_at = observedAt;
    catalog.hardware_sku_index = {
      observed_at: observedAt,
      observed_skus: observations.length,
      history_snapshots_count: priorHistory.length + 1,
      median_eur_per_kwh_excl_btw: medianPerKwh,
      min_eur_per_kwh_excl_btw: minPerKwh,
      max_eur_per_kwh_excl_btw: maxPerKwh,
      wow_pct: wowPct,
      rolling_30d_pct: rolling30d.delta_pct,
      rolling_90d_pct: rolling90d.delta_pct,
    };
    atomicWrite(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`);
  }

  console.log(`OK: ${observations.length}/${TRACKED_SKUS.length} SKUs observed | median EUR ${medianPerKwh}/kWh excl. btw (min ${minPerKwh}, max ${maxPerKwh}) | archived ${priorHistory.length + 1} snapshot(s)`);
}

main();
