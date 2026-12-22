#!/usr/bin/env node
/**
 * Real Dutch Hourly EPEX Spot Battery Arbitrage & Negative-Price Backtester.
 * Fetches live hourly NL wholesale electricity prices (excl. BTW) from EnergyZero API
 * and simulates strict chronological 1-cycle/day commercial BESS arbitrage (0.5C: 2h charge
 * strictly BEFORE 2h discharge, zero look-ahead bias) combined with versioned RVO EIA + KIA rules.
 *
 * Usage:
 *   node scripts/backtest-bess-epex.mjs --days 90
 *   node scripts/backtest-bess-epex.mjs --days 365 --out data/epex-bess-benchmark-latest.json
 *
 * Maintained by https://gridopslag.nl/eia-2026-batterij (TW Works)
 */

import fs from 'node:fs';
import path from 'node:path';

const ROUND_TRIP_EFFICIENCY = 0.88; // LFP commercial BESS incl. inverter losses
const DEPTH_OF_DISCHARGE = 0.90; // Usable window per cycle (5% - 95% SoC)

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function loadFiscalRule(targetYear) {
  const rulesPath = path.resolve('reference/fiscal-rules.json');
  const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  const rule = rules.years?.[String(targetYear)] ?? rules.years?.['2026'];
  if (!rule) throw new Error(`Missing fiscal rules for year ${targetYear} in reference/fiscal-rules.json`);
  return rule;
}

function loadCatalog() {
  const catalogPath = path.resolve('reference/bess-catalog.json');
  return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
}

function calculateKia(investmentEur, brackets) {
  for (const b of brackets) {
    if (b.max === null || investmentEur <= b.max) {
      if (b.type === 'fixed') return Math.round(b.amount);
      if (b.type === 'percent') return Math.round(investmentEur * b.rate);
      if (b.type === 'taper') {
        return Math.max(0, Math.round(b.base - (investmentEur - b.threshold) * b.rate));
      }
    }
  }
  return 0;
}

async function fetchHourlyPricesChunk(fromIso, tillIso) {
  const url = new URL('https://api.energyzero.nl/v1/energyprices');
  url.searchParams.set('fromDate', fromIso);
  url.searchParams.set('tillDate', tillIso);
  url.searchParams.set('interval', '4');
  url.searchParams.set('usageType', '1');
  url.searchParams.set('inclBtw', 'false');

  const res = await fetch(url.toString(), {
    headers: { 'User-Agent': 'nl-netcongestie-tools/2.1 (+https://gridopslag.nl/eia-2026-batterij)' },
  });
  if (!res.ok) {
    throw new Error(`EnergyZero HTTP ${res.status} for ${fromIso}..${tillIso}`);
  }
  const json = await res.json();
  return json.Prices ?? [];
}

async function fetchHourlyPrices(totalDays) {
  const end = new Date();
  end.setUTCHours(23, 59, 59, 999);
  const start = new Date(end.getTime() - (totalDays - 1) * 86400_000);
  start.setUTCHours(0, 0, 0, 0);

  const chunkDays = 30;
  const all = [];
  let cursor = new Date(start);

  while (cursor < end) {
    const chunkEnd = new Date(Math.min(end.getTime(), cursor.getTime() + chunkDays * 86400_000 - 1));
    const prices = await fetchHourlyPricesChunk(cursor.toISOString(), chunkEnd.toISOString());
    all.push(...prices);
    cursor = new Date(chunkEnd.getTime() + 1);
  }

  const seen = new Map();
  for (const p of all) {
    if (p.readingDate && typeof p.price === 'number') {
      seen.set(p.readingDate, p.price);
    }
  }
  return [...seen.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([readingDate, price]) => ({ readingDate, price }));
}

function simulateChronologicalArbitrage(hourlyPrices) {
  const byDay = new Map();
  for (const p of hourlyPrices) {
    const day = p.readingDate.slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(p.price);
  }

  let negativeHours = 0;
  let minPrice = Infinity;
  let maxPrice = -Infinity;
  let sumPrice = 0;

  for (const p of hourlyPrices) {
    if (p.price <= 0) negativeHours += 1;
    if (p.price < minPrice) minPrice = p.price;
    if (p.price > maxPrice) maxPrice = p.price;
    sumPrice += p.price;
  }

  // Strict chronological intra-day 1-cycle/day (0.5C: 2h charge strictly BEFORE 2h discharge)
  let totalSpreadPerKwh = 0;
  let totalProfitableDays = 0;
  const dailySpreads = [];

  for (const [, prices] of byDay) {
    if (prices.length < 20) continue;
    let bestSpread = 0;
    for (let split = 2; split <= prices.length - 2; split++) {
      const before = prices.slice(0, split).sort((a, b) => a - b);
      const after = prices.slice(split).sort((a, b) => b - a);
      const avgCharge2h = (before[0] + before[1]) / 2;
      const avgDischarge2h = (after[0] + after[1]) / 2;
      const netSpread = avgDischarge2h - avgCharge2h / ROUND_TRIP_EFFICIENCY;
      if (netSpread > bestSpread) bestSpread = netSpread;
    }

    if (bestSpread > 0.01) {
      totalSpreadPerKwh += bestSpread;
      totalProfitableDays += 1;
      dailySpreads.push(bestSpread);
    }
  }

  // Continuous 365-day physical SoC DP (0.5C, multi-cycle reference upper bound)
  let dp = [0, -1e9, -1e9];
  let dpCycles = [0, 0, 0];
  for (const h of hourlyPrices) {
    const next = [-1e9, -1e9, -1e9];
    const nextCyc = [0, 0, 0];
    for (let s = 0; s <= 2; s++) {
      if (dp[s] < -1e8) continue;
      if (dp[s] > next[s]) {
        next[s] = dp[s];
        nextCyc[s] = dpCycles[s];
      }
      if (s < 2) {
        const val = dp[s] - (0.5 * h.price) / ROUND_TRIP_EFFICIENCY;
        if (val > next[s + 1]) {
          next[s + 1] = val;
          nextCyc[s + 1] = dpCycles[s];
        }
      }
      if (s > 0) {
        const val = dp[s] + 0.5 * h.price;
        if (val > next[s - 1]) {
          next[s - 1] = val;
          nextCyc[s - 1] = dpCycles[s] + 0.5;
        }
      }
    }
    dp = next;
    dpCycles = nextCyc;
  }
  let bestState = 0;
  for (let s = 1; s <= 2; s++) if (dp[s] > dp[bestState]) bestState = s;

  const daysAnalyzed = byDay.size;
  const annualizedRevenuePerUsableKwh = daysAnalyzed > 0 ? (totalSpreadPerKwh / daysAnalyzed) * 365 : 0;
  const annualizedMultiCycle = daysAnalyzed > 0 ? (dp[bestState] / daysAnalyzed) * 365 : 0;

  return {
    methodology: 'chronological_intraday_1cycle_0.5C',
    days_analyzed: daysAnalyzed,
    hours_analyzed: hourlyPrices.length,
    negative_price_hours: negativeHours,
    avg_price_eur_kwh: Number((sumPrice / Math.max(1, hourlyPrices.length)).toFixed(4)),
    min_price_eur_kwh: Number(minPrice.toFixed(4)),
    max_price_eur_kwh: Number(maxPrice.toFixed(4)),
    profitable_cycle_days: totalProfitableDays,
    avg_net_spread_eur_kwh: Number(
      (dailySpreads.reduce((a, b) => a + b, 0) / Math.max(1, dailySpreads.length)).toFixed(4)
    ),
    annualized_epex_only_eur_per_usable_kwh: Number(annualizedRevenuePerUsableKwh.toFixed(2)),
    multi_cycle_soc_upper_bound_eur_per_usable_kwh: Number(annualizedMultiCycle.toFixed(2)),
    multi_cycle_equivalent_full_cycles: Number(dpCycles[bestState].toFixed(1)),
  };
}

const days = Math.max(7, Math.min(365, Number(parseArg('--days', '90'))));
const currentYear = new Date().getUTCFullYear();
const fiscalRule = loadFiscalRule(currentYear);
const catalog = loadCatalog();
const vpbRate = Number(parseArg('--vpb', String(fiscalRule.vpb_low_rate ?? 0.19)));
const outPath = parseArg('--out', null);

console.log(`Fetching last ${days} days of real Dutch hourly EPEX Spot prices (excl. BTW)...`);
const hourly = await fetchHourlyPrices(days);

// Data Contract check
const minRequiredHours = Math.floor(days * 23);
if (hourly.length < minRequiredHours) {
  throw new Error(`Data Contract violation: expected >=${minRequiredHours} hourly EPEX rows for ${days} days, got ${hourly.length}`);
}

const market = simulateChronologicalArbitrage(hourly);

const systems = (catalog.benchmark_tiers ?? [])
  .filter((t) => [50, 100, 250, 500].includes(t.kwh))
  .map((sys) => {
    const usableKwh = sys.kwh * DEPTH_OF_DISCHARGE;
    const eia = Math.round(sys.investment_eur * fiscalRule.eia_rate);
    const kia = calculateKia(sys.investment_eur, fiscalRule.kia_brackets);
    const netTaxBenefit = Math.round((eia + kia) * vpbRate);
    const netInvestment = sys.investment_eur - netTaxBenefit;
    const annualEpexArbitrage = Math.round(usableKwh * market.annualized_epex_only_eur_per_usable_kwh);
    const simplePaybackYears =
      annualEpexArbitrage > 0 ? Number((netInvestment / annualEpexArbitrage).toFixed(1)) : null;

    return {
      kwh: sys.kwh,
      usable_kwh: usableKwh,
      eia_code: sys.eia_code,
      investment_eur: sys.investment_eur,
      net_investment_after_eia_kia_eur: netInvestment,
      annual_epex_arbitrage_only_eur: annualEpexArbitrage,
      epex_only_payback_years: simplePaybackYears,
    };
  });

const payload = {
  generated_at: new Date().toISOString(),
  fiscal_year: fiscalRule.year,
  fiscal_status: fiscalRule.status,
  source: 'EnergyZero NL Hourly EPEX Spot API (excl. BTW)',
  reference_url: 'https://gridopslag.nl/eia-2026-batterij',
  assumptions: {
    methodology: 'Strict chronological intra-day 1-cycle/day (0.5C: 2h charge strictly before 2h discharge, zero look-ahead bias)',
    round_trip_efficiency: ROUND_TRIP_EFFICIENCY,
    depth_of_discharge: DEPTH_OF_DISCHARGE,
    vpb_rate: vpbRate,
    eia_rate: fiscalRule.eia_rate,
    note: 'EPEX day-ahead 1-cycle/day arbitrage only; excludes additional peak-shaving, avoided transport tariff, and TenneT imbalance revenue.',
  },
  market_summary: market,
  systems,
};

if (outPath) {
  atomicWrite(path.resolve(outPath), JSON.stringify(payload, null, 2) + '\n');
  console.log(`Saved benchmark JSON to ${outPath}`);
}

console.log('\nMarket summary (chronological NL hourly EPEX Spot):');
console.log(market);
console.log('\nSimulated EPEX-only battery performance (excl. peak shaving / imbalance):');
console.table(systems);
