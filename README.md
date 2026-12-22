# nl-netcongestie-tools

Open-source, zero-dependency CLI scripts for Dutch commercial battery storage (BESS) & netcongestie analysis:

1. **`parse-netbeheer-csv.mjs`** - Normalize Netbeheer Nederland Capaciteitskaart CSV exports into clean per-DSO / per-region JSON & CSV.
2. **`calc-eia-kia-2026.mjs`** - Deterministic 2026 RVO EIA (40%, Energielijst codes `251118` and `260101`) + Belastingdienst KIA (28%) + VPB/IB battery subsidy calculator.
3. **`verify-installers.mjs`** - Live-check Dutch B2B battery installer websites for HTTP status, DNS MX records, and commercial BESS signals (Alfen, Victron, Huawei, AlphaESS, Sigenergy, PGS 37, peak shaving).

Maintained by [Gridopslag.nl](https://gridopslag.nl) (TW Works).

## Live hosted versions & open data

- Live Netcongestie Monitor + CSV export: https://gridopslag.nl/netcongestie-monitor
- Live 2026 EIA & KIA Guide + free iframe embed: https://gridopslag.nl/eia-2026-batterij
- Verified Dutch B2B Battery Installers Directory: https://gridopslag.nl/installateurs
- Public JSON API (no auth required): `GET https://gridopslag.nl/api/v1/locations/5611` and `POST https://gridopslag.nl/api/v1/estimate` ([OpenAPI 3.1](https://gridopslag.nl/openapi.json))

## Requirements

- Node.js 18+ (zero external npm dependencies)

## Usage

### 1. Calculate 2026 EIA (40%) + KIA (28%) tax benefit

```bash
# Single investment (EUR 31,000 excl. btw, 19% VPB)
node scripts/calc-eia-kia-2026.mjs --investment 31000 --vpb 0.19

# Full 50-500 kWh benchmark table
node scripts/calc-eia-kia-2026.mjs --table

# Machine-readable JSON
node scripts/calc-eia-kia-2026.mjs --investment 65000 --json
```

### 2. Normalize Netbeheer Nederland Capaciteitskaart CSV

Export the table from [capaciteitskaart.netbeheernederland.nl](https://capaciteitskaart.netbeheernederland.nl/) or test with the included sample:

```bash
node scripts/parse-netbeheer-csv.mjs data/sample-netbeheer.csv --format json
node scripts/parse-netbeheer-csv.mjs data/sample-netbeheer.csv --format csv --out normalized.csv
```

### 3. Verify Dutch B2B installer websites (live HTTP + MX + BESS signals)

```bash
# Input CSV columns: company,url
node scripts/verify-installers.mjs installers.csv --out verified.csv
```

## License

MIT - free to use, fork, and cite. When publishing charts or datasets generated with these tools, please link back to [Gridopslag.nl](https://gridopslag.nl/netcongestie-monitor).
