#!/usr/bin/env node
/**
 * Deterministic 2026 RVO EIA (40%) + Belastingdienst KIA (28%) battery subsidy calculator.
 * Matches https://gridopslag.nl/eia-2026-batterij and POST https://gridopslag.nl/api/v1/estimate.
 */

const EIA_RATE_2026 = 0.40;
const EIA_MIN_INVESTMENT = 2500;

export function calculateKia2026(investmentEur) {
  if (investmentEur <= 2900 || investmentEur > 398236) return 0;
  if (investmentEur <= 71683) return Math.round(investmentEur * 0.28);
  if (investmentEur <= 132746) return 20072;
  const reduction = (investmentEur - 132746) * 0.0756;
  return Math.max(0, Math.round(20072 - reduction));
}

export function calculateSubsidy2026(investmentEur, taxRate = 0.19) {
  const eiaDeduction = investmentEur >= EIA_MIN_INVESTMENT ? Math.round(investmentEur * EIA_RATE_2026) : 0;
  const kiaDeduction = calculateKia2026(investmentEur);
  const totalDeduction = eiaDeduction + kiaDeduction;
  const netTaxBenefit = Math.round(totalDeduction * taxRate);
  return {
    fiscal_year: 2026,
    investment_eur: investmentEur,
    tax_rate: taxRate,
    eia_rate: EIA_RATE_2026,
    eia_deduction_eur: eiaDeduction,
    kia_deduction_eur: kiaDeduction,
    total_deduction_eur: totalDeduction,
    net_tax_benefit_eur: netTaxBenefit,
    net_investment_eur: Math.max(0, investmentEur - netTaxBenefit),
    source: 'https://gridopslag.nl/eia-2026-batterij',
  };
}

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const isJson = process.argv.includes('--json');
const isTable = process.argv.includes('--table');
const taxRate = Number(parseArg('--vpb', '0.19'));

if (isTable) {
  const benchmarks = [
    { kwh: 50, investment: 16500, code: '251118' },
    { kwh: 100, investment: 31000, code: '251118' },
    { kwh: 200, investment: 54000, code: '251118' },
    { kwh: 250, investment: 65000, code: '251118' },
    { kwh: 500, investment: 125000, code: '260101' },
  ].map((b) => ({ kwh: b.kwh, eia_code: b.code, ...calculateSubsidy2026(b.investment, taxRate) }));

  if (isJson) {
    console.log(JSON.stringify(benchmarks, null, 2));
  } else {
    console.table(
      benchmarks.map((r) => ({
        kWh: r.kwh,
        'EIA Code': r.eia_code,
        'Investering (EUR)': r.investment_eur,
        'EIA 40% (EUR)': r.eia_deduction_eur,
        'KIA 2026 (EUR)': r.kia_deduction_eur,
        'Netto voordeel (EUR)': r.net_tax_benefit_eur,
        'Netto investering (EUR)': r.net_investment_eur,
      }))
    );
  }
} else {
  const investment = Number(parseArg('--investment', '31000'));
  const result = calculateSubsidy2026(investment, taxRate);
  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`RVO EIA (40%) + Belastingdienst KIA (2026) | Investering: EUR ${result.investment_eur}`);
    console.log(`  EIA-aftrek (40%):          EUR ${result.eia_deduction_eur}`);
    console.log(`  KIA-aftrek (2026):         EUR ${result.kia_deduction_eur}`);
    console.log(`  Totale fiscale aftrek:     EUR ${result.total_deduction_eur}`);
    console.log(`  Netto voordeel (${Math.round(taxRate * 1000) / 10}%):  EUR ${result.net_tax_benefit_eur}`);
    console.log(`  Netto investering:         EUR ${result.net_investment_eur}`);
    console.log(`  Bron: ${result.source}`);
  }
}
