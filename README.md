# nl-netcongestie-tools

Live open-data pipelines and zero-dependency CLI tools for Dutch commercial battery storage (BESS) & netcongestie analysis. Automatically refreshed every Monday via GitHub Actions.

Maintained by [Gridopslag.nl](https://gridopslag.nl) (TW Works).

## What this repo gives you (real live data, zero API keys)

1. **Live Netbeheer Nederland Substation & Waitlist Tracker (`scripts/fetch-netbeheer-live.mjs`)**
   - Pulls all 1,086 raw map polygons directly from the official Netbeheer Nederland / Esri NL ArcGIS REST FeatureServer (`Capaciteitskaart_elektriciteitsnet_v2_afname`) and **deduplicates by `(RNB, voedingsgebied_id)` into 567 unique Dutch substations** so multi-polygon areas are never double-counted.
   - Decodes the official congestion status codes (`0` beschikbaar, `1` geel, `2` oranje, `3` rood), exports clean [CSV](data/substations-latest.csv) + [JSON](data/substations-latest.json) + [per-DSO totals](data/dso-summary.json), and maintains a weekly historical diff in [data/changelog.md](data/changelog.md).
2. **365-Day Dutch Hourly EPEX Spot Battery Backtester (`scripts/backtest-bess-epex.mjs`)**
   - Fetches **8,759 real hourly Dutch wholesale electricity prices** (excl. BTW) from the live EnergyZero NL API.
   - Counts exact negative-price hours, computes daily spreads, and simulates realistic 1-cycle/day commercial BESS arbitrage (88% round-trip efficiency, 90% DoD) combined with 2026 RVO EIA (40%, codes `251118`/`260101`) + Belastingdienst KIA (28%).
   - Outputs [data/epex-bess-benchmark-latest.json](data/epex-bess-benchmark-latest.json).
3. **Helper utilities**
   - `scripts/calc-eia-kia-2026.mjs` - Standalone 2026 RVO EIA + KIA fiscal deduction CLI.
   - `scripts/parse-netbeheer-csv.mjs` - CSV normalizer for manual Capaciteitskaart exports.
   - `scripts/verify-installers.mjs` - Live HTTP + DNS MX + BESS keyword checker for Dutch installer lists.

## Latest Live Snapshot (2026-12-22)

### Dutch DSO Congestion & Waitlists (567 unique substations, deduplicated from 1,086 ArcGIS polygons)

| Netbeheerder (DSO) | Unique Substations | Afname Code Rood | Afname Waitlist Requests | Afname Waitlist (MW) | Teruglevering Waitlist (MW) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Enexis** | 113 | 95 | 7,688 | 3,357.0 MW | 3,592.4 MW |
| **Liander** | 241 | 223 | 6,407 | 3,276.1 MW | 2,075.1 MW |
| **Stedin** | 205 | 44 | 7,476 | 1,176.8 MW | 249.6 MW |
| **Enexis, Rendo** | 2 | 2 | 68 | 50.7 MW | 82.6 MW |
| **Coteq, Enexis** | 4 | 4 | 161 | 32.6 MW | 146.3 MW |
| **Westland** | 2 | 0 | 0 | 0.0 MW | 104.0 MW |
| **Total (regional DSOs)** | **567** | **368** | **21,800** | **7,893.2 MW** | **6,250.0 MW** |

### 365-Day Dutch EPEX Spot Battery Arbitrage (excl. peak shaving / imbalance)

- **Hours analyzed:** 8,759 (365 days)
- **Negative-price hours (`<= EUR 0/kWh`):** 415
- **Price range:** EUR -0.4984/kWh to EUR 0.9010/kWh (average EUR 0.1303/kWh)
- **Average net daily spread (88% RTE):** EUR 0.1381/kWh (**EUR 50.41 / usable kWh / year**)

| System | Usable kWh | Investment (excl. BTW) | Net after 2026 EIA+KIA (19% VPB) | Annual EPEX Arbitrage Only | Simple Payback (EPEX only) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **50 kWh** | 45 kWh | EUR 16,500 | EUR 14,368 | EUR 2,268/yr | 6.3 yr |
| **100 kWh** | 90 kWh | EUR 31,000 | EUR 26,995 | EUR 4,537/yr | 5.9 yr |
| **250 kWh** | 225 kWh | EUR 65,000 | EUR 56,602 | EUR 11,342/yr | 5.0 yr |
| **500 kWh** | 450 kWh | EUR 125,000 | EUR 111,686 | EUR 22,685/yr | 4.9 yr |

## Run it yourself (Node.js 18+, zero `npm install`)

```bash
# 1. Fetch all 1,086 live Dutch substations + compute weekly waitlist diff
node scripts/fetch-netbeheer-live.mjs

# 2. Backtest a commercial battery on the last 365 days of real NL EPEX prices
node scripts/backtest-bess-epex.mjs --days 365

# 3. Quick 90-day EPEX backtest at 25.8% VPB
node scripts/backtest-bess-epex.mjs --days 90 --vpb 0.258
```

## Live hosted tools & API

- Netcongestie Monitor & CSV: https://gridopslag.nl/netcongestie-monitor
- 2026 EIA & KIA Guide + free iframe embed: https://gridopslag.nl/eia-2026-batterij
- Verified Dutch B2B Battery Installers: https://gridopslag.nl/installateurs
- Public JSON API (no auth): `GET https://gridopslag.nl/api/v1/locations/5611` ([OpenAPI 3.1](https://gridopslag.nl/openapi.json))

## License

MIT - free to use, fork, and cite. When publishing charts or articles built on these datasets, please cite [Gridopslag.nl](https://gridopslag.nl/netcongestie-monitor).
