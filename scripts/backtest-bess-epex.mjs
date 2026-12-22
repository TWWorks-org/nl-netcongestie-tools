#!/usr/bin/env node
/**
 * Real Dutch Hourly EPEX Spot Battery Arbitrage & Negative-Price Backtester.
 * Fetches live hourly NL wholesale electricity prices (excl. BTW) from EnergyZero API
 * and simulates realistic 1-cycle/day commercial BESS arbitrage (50 / 100 / 250 / 500 kWh)
 * combined with 2026 RVO EIA (40%) + Belastingdienst KIA (28%) tax deductions.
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

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function calculateKia2026(investmentEur) {
  if (investmentEur <= 2900 || investmentEur > 398236) return 0;
  if (investmentEur <= 71683) return Math.round(investmentEur * 0.28);
  if (investmentEur <= 132746) return 20072;
  return Math.max(0, Math.round(20072 - (investmentEur - 132746) * 0.0756));
}

async function fetchHourlyPricesChunk(fromIso, tillIso) {
  const url = new URL('https://api.energyzero.nl/v1/energyprices');
  url.searchParams.set('fromDate', fromIso);
  url.searchParams.set('tillDate', tillIso);
  url.searchParams.set('interval', '4');
  url.searchParams.set('usageType', '1');
  url.searchParams.set('inclBtw', 'false');

  const res = await fetch(url.toString(), {
    headers: { 'User-Agent': 'nl-netcongestie-tools/2.0 (+https://gridopslag.nl/eia-2026-batterij)' },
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

  // EnergyZero handles ~30-day chunks reliably
  const chunkDays = 30;
  const all = [];
  let cursor = new Date(start);

  while (cursor < end) {
    const chunkEnd = new Date(Math.min(end.getTime(), cursor.getTime() + chunkDays * 86400_000 - 1));
    const prices = await fetchHourlyPricesChunk(cursor.toISOString(), chunkEnd.toISOString());
    all.push(...prices);
    cursor = new Date(chunkEnd.getTime() + 1);
  }

  // Deduplicate by readingDate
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

function simulateDailyArbitrage(hourlyPrices) {
  // Group by YYYY-MM-DD
  const byDay = new Map();
  for (const p of hourlyPrices) {
    const day = p.readingDate.slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(p.price);
  }

  let totalSpreadPerKwh = 0;
  let totalProfitableDays = 0;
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

  // Realistic 0.5C battery (2 hours charge, 2 hours discharge per day)
  const dailySpreads = [];
  for (const [, prices] of byDay) {
    if (prices.length < 20) continue;
    const sorted = [...prices].sort((a, b) => a - b);
    const avgCharge2h = (sorted[0] + sorted[1]) / 2;
    const avgDischarge2h = (sorted[sorted.length - 1] + sorted[sorted.length - 2]) / 2;

    // Net EUR per usable kWh discharged after round-trip efficiency
    const netSpread = avgDischarge2h - avgCharge2h / ROUND_TRIP_EFFICIENCY;
    if (netSpread > 0.01) {
      totalSpreadPerKwh += netSpread;
      totalProfitableDays += 1;
      dailySpreads.push(netSpread);
    }
  }

  const daysAnalyzed = byDay.size;
  const annualizedRevenuePerUsableKwh =
    daysAnalyzed > 0 ? (totalSpreadPerKwh / daysAnalyzed) * 365 : 0;

  return {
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
  };
}

const days = Math.max(7, Math.min(365, Number(parseArg('--days', '90'))));
const vpbRate = Number(parseArg('--vpb', '0.19'));
const outPath = parseArg('--out', null);

console.log(`Fetching last ${days} days of real Dutch hourly EPEX Spot prices (excl. BTW)...`);
const hourly = await fetchHourlyPrices(days);
const market = simulateDailyArbitrage(hourly);

const systems = [
  { kwh: 50, investment_eur: 16500, eia_code: '251118' },
  { kwh: 100, investment_eur: 31000, eia_code: '251118' },
  { kwh: 250, investment_eur: 65000, eia_code: '251118' },
  { kwh: 500, investment_eur: 125000, eia_code: '260101' },
].map((sys) => {
  const usableKwh = sys.kwh * DEPTH_OF_DISCHARGE;
  const eia = Math.round(sys.investment_eur * 0.40);
  const kia = calculateKia2026(sys.investment_eur);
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
  source: 'EnergyZero NL Hourly EPEX Spot API (excl. BTW)',
  reference_url: 'https://gridopslag.nl/eia-2026-batterij',
  assumptions: {
    round_trip_efficiency: ROUND_TRIP_EFFICIENCY,
    depth_of_discharge: DEPTH_OF_DISCHARGE,
    vpb_rate: vpbRate,
    note: 'EPEX day-ahead 1-cycle/day arbitrage only; excludes additional peak-shaving, avoided transport tariff, and TenneT imbalance revenue.',
  },
  market_summary: market,
  systems,
};

if (outPath) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Saved benchmark JSON to ${outPath}`);
}

console.log('\nMarket summary (real NL hourly EPEX Spot):');
console.log(market);
console.log('\nSimulated EPEX-only battery performance (excl. peak shaving / imbalance):');
console.table(systems);
