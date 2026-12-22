#!/usr/bin/env node
/**
 * Live fetcher, Data Contract validator, SCD Type 2 archiver, and historical diff engine
 * for the official Netbeheer Nederland Capaciteitskaart (Esri NL ArcGIS REST FeatureServer v2).
 *
 * Outputs:
 *   - data/substations-latest.json
 *   - data/substations-latest.csv
 *   - data/dso-summary.json
 *   - data/delta-latest.json (weekly + 30-day rolling diff)
 *   - data/history/YYYY-MM-DD.json (SCD Type 2 snapshot archive)
 *   - data/datapackage.json (Frictionless Data Package manifest, CC-BY 4.0)
 *   - data/changelog.md
 *
 * Maintained by https://gridopslag.nl/netcongestie-monitor (TW Works)
 */

import fs from 'node:fs';
import path from 'node:path';

const LAYER_URL =
  'https://services.arcgis.com/nSZVuSZjHpEZZbRo/arcgis/rest/services/Capaciteitskaart_elektriciteitsnet_v2_afname/FeatureServer/0/query';

const STATUS_CODE_MAP = {
  0: 'beschikbaar',
  1: 'geel',
  2: 'oranje',
  3: 'rood',
};

const CONTRACT_MIN_SUBSTATIONS = 500;
const CONTRACT_MAX_DROP_RATIO = 0.25;
const FORCE_WRITE = process.argv.includes('--force');

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function decodeStatus(code, name) {
  if (name === '0' || code === null || code === undefined || code === -1) return 'onbekend';
  return STATUS_CODE_MAP[Number(code)] ?? 'onbekend';
}

async function fetchAllSubstations() {
  const pageSize = 500;
  let offset = 0;
  const rows = [];

  while (true) {
    const params = new URLSearchParams({
      where: "RNB IS NOT NULL AND voedingsgebied_naam <> '0'",
      outFields:
        'OBJECTID,voedingsgebied_id,voedingsgebied_naam,RNB,afname,opwek,unieke_verzoeken_afname,wachtrij_afname,unieke_verzoeken_invoeding,wachtrij_invoeding',
      returnGeometry: 'false',
      orderByFields: 'OBJECTID ASC',
      resultOffset: String(offset),
      resultRecordCount: String(pageSize),
      f: 'json',
    });

    const res = await fetch(`${LAYER_URL}?${params.toString()}`, {
      headers: { 'User-Agent': 'nl-netcongestie-tools/2.1 (+https://gridopslag.nl/netcongestie-monitor)' },
    });
    if (!res.ok) {
      throw new Error(`ArcGIS HTTP ${res.status}: ${await res.text()}`);
    }
    const json = await res.json();
    if (json.error) {
      throw new Error(`ArcGIS API error: ${JSON.stringify(json.error)}`);
    }

    const features = json.features ?? [];
    for (const f of features) {
      const a = f.attributes ?? {};
      const name = String(a.voedingsgebied_naam ?? '').trim();
      const id = String(a.voedingsgebied_id ?? a.OBJECTID).trim();
      if (!name || name === '0') continue;

      rows.push({
        voedingsgebied_id: id,
        voedingsgebied_naam: name,
        dso: String(a.RNB ?? '').trim(),
        afname_status: decodeStatus(a.afname, name),
        opwek_status: decodeStatus(a.opwek, name),
        wachtrij_afname_verzoeken: Number(a.unieke_verzoeken_afname ?? 0) || 0,
        wachtrij_afname_mw: Number((Number(a.wachtrij_afname ?? 0) || 0).toFixed(3)),
        wachtrij_invoeding_verzoeken: Number(a.unieke_verzoeken_invoeding ?? 0) || 0,
        wachtrij_invoeding_mw: Number((Number(a.wachtrij_invoeding ?? 0) || 0).toFixed(3)),
      });
    }

    if (!json.exceededTransferLimit || features.length < pageSize) {
      break;
    }
    offset += features.length;
  }

  return rows;
}

function statusSeverity(status) {
  return { onbekend: 0, beschikbaar: 1, geel: 2, oranje: 3, rood: 4 }[status] ?? 0;
}

function deduplicateSubstations(rawRows) {
  const byKey = new Map();
  for (const r of rawRows) {
    const key = `${r.dso}::${r.voedingsgebied_id}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...r, polygon_count: 1 });
      continue;
    }
    existing.polygon_count += 1;
    if (statusSeverity(r.afname_status) > statusSeverity(existing.afname_status)) {
      existing.afname_status = r.afname_status;
    }
    if (statusSeverity(r.opwek_status) > statusSeverity(existing.opwek_status)) {
      existing.opwek_status = r.opwek_status;
    }
    existing.wachtrij_afname_verzoeken = Math.max(existing.wachtrij_afname_verzoeken, r.wachtrij_afname_verzoeken);
    existing.wachtrij_afname_mw = Math.max(existing.wachtrij_afname_mw, r.wachtrij_afname_mw);
    existing.wachtrij_invoeding_verzoeken = Math.max(existing.wachtrij_invoeding_verzoeken, r.wachtrij_invoeding_verzoeken);
    existing.wachtrij_invoeding_mw = Math.max(existing.wachtrij_invoeding_mw, r.wachtrij_invoeding_mw);
  }
  return [...byKey.values()].sort((a, b) => {
    if (b.wachtrij_afname_mw !== a.wachtrij_afname_mw) return b.wachtrij_afname_mw - a.wachtrij_afname_mw;
    return `${a.dso}::${a.voedingsgebied_id}`.localeCompare(`${b.dso}::${b.voedingsgebied_id}`);
  });
}

function validateDataContract(substations, previousRows) {
  if (substations.length < CONTRACT_MIN_SUBSTATIONS) {
    throw new Error(`Data Contract violation: expected >=${CONTRACT_MIN_SUBSTATIONS} substations, got ${substations.length}`);
  }
  const missingDso = substations.filter((r) => !r.dso).length;
  if (missingDso > 0) {
    throw new Error(`Data Contract violation: ${missingDso} substations have empty DSO`);
  }
  const nextTotalMw = substations.reduce((a, r) => a + r.wachtrij_afname_mw, 0);
  if (nextTotalMw <= 0) {
    throw new Error(`Data Contract violation: total afname MW is ${nextTotalMw}`);
  }
  if (!FORCE_WRITE && Array.isArray(previousRows) && previousRows.length >= CONTRACT_MIN_SUBSTATIONS) {
    const prevTotalMw = previousRows.reduce((a, r) => a + (Number(r.wachtrij_afname_mw) || 0), 0);
    if (prevTotalMw > 0 && (prevTotalMw - nextTotalMw) / prevTotalMw > CONTRACT_MAX_DROP_RATIO) {
      throw new Error(
        `Data Contract violation: total afname MW dropped >25% (${prevTotalMw.toFixed(1)} -> ${nextTotalMw.toFixed(1)} MW). Re-run with --force if upstream changed legitimately.`
      );
    }
  }
}

function summarizeByDso(rows) {
  const byDso = new Map();
  for (const r of rows) {
    const key = r.dso || 'Onbekend';
    if (!byDso.has(key)) {
      byDso.set(key, {
        dso: key,
        substations: 0,
        afname_rood: 0,
        afname_oranje: 0,
        opwek_rood: 0,
        wachtrij_afname_verzoeken: 0,
        wachtrij_afname_mw: 0,
        wachtrij_invoeding_verzoeken: 0,
        wachtrij_invoeding_mw: 0,
      });
    }
    const s = byDso.get(key);
    s.substations += 1;
    if (r.afname_status === 'rood') s.afname_rood += 1;
    if (r.afname_status === 'oranje') s.afname_oranje += 1;
    if (r.opwek_status === 'rood') s.opwek_rood += 1;
    s.wachtrij_afname_verzoeken += r.wachtrij_afname_verzoeken;
    s.wachtrij_afname_mw += r.wachtrij_afname_mw;
    s.wachtrij_invoeding_verzoeken += r.wachtrij_invoeding_verzoeken;
    s.wachtrij_invoeding_mw += r.wachtrij_invoeding_mw;
  }

  return [...byDso.values()]
    .map((s) => ({
      ...s,
      wachtrij_afname_mw: Number(s.wachtrij_afname_mw.toFixed(1)),
      wachtrij_invoeding_mw: Number(s.wachtrij_invoeding_mw.toFixed(1)),
    }))
    .sort((a, b) => b.wachtrij_afname_mw - a.wachtrij_afname_mw);
}

function computeStructuredDelta(baselineDate, baselineRows, currentDate, currentRows) {
  if (!Array.isArray(baselineRows) || baselineRows.length === 0) {
    return {
      baseline_date: baselineDate,
      current_date: currentDate,
      has_baseline: false,
      delta_afname_verzoeken: 0,
      delta_afname_mw: 0,
      delta_invoeding_verzoeken: 0,
      delta_invoeding_mw: 0,
      status_flips_count: 0,
      new_red_afname_count: 0,
      status_flips: [],
      top_mw_increases: [],
    };
  }

  const prevMap = new Map(baselineRows.map((r) => [`${r.dso}::${r.voedingsgebied_id}`, r]));
  const statusFlips = [];
  const mwChanges = [];
  let deltaAfnameReq = 0;
  let deltaAfnameMw = 0;
  let deltaInvoedingReq = 0;
  let deltaInvoedingMw = 0;
  let newRedAfname = 0;

  for (const r of currentRows) {
    const p = prevMap.get(`${r.dso}::${r.voedingsgebied_id}`);
    if (!p) continue;
    const dReq = r.wachtrij_afname_verzoeken - (Number(p.wachtrij_afname_verzoeken) || 0);
    const dMw = Number((r.wachtrij_afname_mw - (Number(p.wachtrij_afname_mw) || 0)).toFixed(3));
    deltaAfnameReq += dReq;
    deltaAfnameMw += dMw;
    deltaInvoedingReq += r.wachtrij_invoeding_verzoeken - (Number(p.wachtrij_invoeding_verzoeken) || 0);
    deltaInvoedingMw += r.wachtrij_invoeding_mw - (Number(p.wachtrij_invoeding_mw) || 0);

    if (p.afname_status !== r.afname_status || p.opwek_status !== r.opwek_status) {
      if (p.afname_status !== 'rood' && r.afname_status === 'rood') newRedAfname += 1;
      statusFlips.push({
        voedingsgebied_id: r.voedingsgebied_id,
        voedingsgebied_naam: r.voedingsgebied_naam,
        dso: r.dso,
        prev_afname_status: p.afname_status,
        afname_status: r.afname_status,
        prev_opwek_status: p.opwek_status,
        opwek_status: r.opwek_status,
        delta_afname_mw: dMw,
      });
    }

    if (dMw > 0.1) {
      mwChanges.push({
        voedingsgebied_id: r.voedingsgebied_id,
        voedingsgebied_naam: r.voedingsgebied_naam,
        dso: r.dso,
        delta_afname_mw: Number(dMw.toFixed(1)),
        current_afname_mw: Number(r.wachtrij_afname_mw.toFixed(1)),
      });
    }
  }

  mwChanges.sort((a, b) => b.delta_afname_mw - a.delta_afname_mw);

  return {
    baseline_date: baselineDate,
    current_date: currentDate,
    has_baseline: true,
    delta_afname_verzoeken: deltaAfnameReq,
    delta_afname_mw: Number(deltaAfnameMw.toFixed(1)),
    delta_invoeding_verzoeken: deltaInvoedingReq,
    delta_invoeding_mw: Number(deltaInvoedingMw.toFixed(1)),
    status_flips_count: statusFlips.length,
    new_red_afname_count: newRedAfname,
    status_flips: statusFlips.slice(0, 50),
    top_mw_increases: mwChanges.slice(0, 15),
  };
}

function buildChangelogBlock(delta, totalSubstations, currentRows) {
  if (!delta.has_baseline) {
    return [
      `## ${delta.current_date} (Initial Live Snapshot)`,
      '',
      `- Substations captured: **${totalSubstations}**`,
      `- Total regional afname waitlist (excl. TenneT HS): **${currentRows.reduce((a, r) => a + r.wachtrij_afname_verzoeken, 0).toLocaleString('en-US')} requests** (${currentRows.reduce((a, r) => a + r.wachtrij_afname_mw, 0).toFixed(1)} MW)`,
      `- Total regional teruglevering waitlist: **${currentRows.reduce((a, r) => a + r.wachtrij_invoeding_verzoeken, 0).toLocaleString('en-US')} requests** (${currentRows.reduce((a, r) => a + r.wachtrij_invoeding_mw, 0).toFixed(1)} MW)`,
      '',
    ].join('\n');
  }

  const lines = [
    `## ${delta.current_date} (vs ${delta.baseline_date})`,
    '',
    `- Substations tracked: **${totalSubstations}**`,
    `- Net change in regional afname waitlist: **${delta.delta_afname_verzoeken >= 0 ? '+' : ''}${delta.delta_afname_verzoeken} requests** (${delta.delta_afname_mw >= 0 ? '+' : ''}${delta.delta_afname_mw.toFixed(1)} MW)`,
    `- Status flips: **${delta.status_flips_count}** (${delta.new_red_afname_count} newly Code Red on afname)`,
  ];
  for (const flip of delta.status_flips.slice(0, 30)) {
    lines.push(
      `- **${flip.voedingsgebied_naam}** (${flip.dso}): afname ${flip.prev_afname_status} -> ${flip.afname_status}, opwek ${flip.prev_opwek_status} -> ${flip.opwek_status}`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function toCsv(rows) {
  const cols = [
    'voedingsgebied_id',
    'voedingsgebied_naam',
    'dso',
    'afname_status',
    'opwek_status',
    'wachtrij_afname_verzoeken',
    'wachtrij_afname_mw',
    'wachtrij_invoeding_verzoeken',
    'wachtrij_invoeding_mw',
  ];
  return (
    [cols.join(','), ...rows.map((r) => cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(','))].join('\n') +
    '\n'
  );
}

function buildDataPackage(fetchedAt, totalSubstations) {
  return {
    profile: 'tabular-data-package',
    name: 'nl-netcongestie-open-data',
    title: 'Netherlands Grid Congestion & BESS Arbitrage Open Dataset (Gridopslag.nl)',
    description:
      'Weekly deduplicated regional DSO substation waitlists from Netbeheer Nederland Capaciteitskaart (excl. TenneT HS) plus 365-day chronological NL EPEX Spot BESS backtest.',
    version: fetchedAt.slice(0, 10),
    created: fetchedAt,
    homepage: 'https://gridopslag.nl/netcongestie-monitor',
    licenses: [
      {
        name: 'CC-BY-4.0',
        title: 'Creative Commons Attribution 4.0 International',
        path: 'https://creativecommons.org/licenses/by/4.0/',
      },
    ],
    contributors: [
      {
        title: 'Gridopslag.nl (TW Works)',
        path: 'https://gridopslag.nl',
        role: 'publisher',
      },
    ],
    sources: [
      {
        title: 'Netbeheer Nederland Capaciteitskaart (Esri NL ArcGIS FeatureServer v2)',
        path: LAYER_URL,
      },
      {
        title: 'EnergyZero NL Hourly EPEX Spot API (excl. BTW)',
        path: 'https://api.energyzero.nl/v1/energyprices',
      },
    ],
    resources: [
      {
        name: 'substations-latest',
        path: 'substations-latest.csv',
        profile: 'tabular-data-resource',
        format: 'csv',
        mediatype: 'text/csv',
        title: `Deduplicated Dutch Regional Substations (${totalSubstations} rows)`,
        schema: {
          primaryKey: ['dso', 'voedingsgebied_id'],
          fields: [
            { name: 'voedingsgebied_id', type: 'string', description: 'Official Netbeheer voedingsgebied identifier' },
            { name: 'voedingsgebied_naam', type: 'string', description: 'Substation / service area name' },
            { name: 'dso', type: 'string', description: 'Regional distribution system operator (Enexis, Liander, Stedin, etc.)' },
            { name: 'afname_status', type: 'string', constraints: { enum: ['beschikbaar', 'geel', 'oranje', 'rood', 'onbekend'] } },
            { name: 'opwek_status', type: 'string', constraints: { enum: ['beschikbaar', 'geel', 'oranje', 'rood', 'onbekend'] } },
            { name: 'wachtrij_afname_verzoeken', type: 'integer', description: 'Unique commercial demand waitlist requests' },
            { name: 'wachtrij_afname_mw', type: 'number', description: 'Commercial demand waitlist capacity in MW' },
            { name: 'wachtrij_invoeding_verzoeken', type: 'integer', description: 'Unique generation feed-in waitlist requests' },
            { name: 'wachtrij_invoeding_mw', type: 'number', description: 'Generation feed-in waitlist capacity in MW' },
          ],
        },
      },
      {
        name: 'delta-latest',
        path: 'delta-latest.json',
        format: 'json',
        mediatype: 'application/json',
        title: 'Weekly and 30-Day Rolling Grid Congestion Delta',
      },
      {
        name: 'epex-bess-benchmark-latest',
        path: 'epex-bess-benchmark-latest.json',
        format: 'json',
        mediatype: 'application/json',
        title: '365-Day Chronological NL EPEX Spot BESS Arbitrage Benchmark',
      },
    ],
  };
}

const dataDir = path.resolve('data');
const historyDir = path.join(dataDir, 'history');
fs.mkdirSync(historyDir, { recursive: true });

const latestJsonPath = path.join(dataDir, 'substations-latest.json');
let previousSnapshot = null;
let previousRows = [];
if (fs.existsSync(latestJsonPath)) {
  try {
    previousSnapshot = JSON.parse(fs.readFileSync(latestJsonPath, 'utf8'));
    previousRows = previousSnapshot.substations ?? [];
  } catch {
    previousRows = [];
  }
}

const fetchedAt = new Date().toISOString();
const snapshotDate = fetchedAt.slice(0, 10);
const rawFeatures = await fetchAllSubstations();
const substations = deduplicateSubstations(rawFeatures);

// Enforce Data Contract before touching any output file
validateDataContract(substations, previousRows);

const dsoSummary = summarizeByDso(substations);
const topCongested = substations.slice(0, 15);

// Archive SCD Type 2 snapshot in data/history/YYYY-MM-DD.json
const historyFile = path.join(historyDir, `${snapshotDate}.json`);
atomicWrite(
  historyFile,
  JSON.stringify(
    {
      snapshot_date: snapshotDate,
      fetched_at: fetchedAt,
      total_substations: substations.length,
      dso_summary: dsoSummary,
      substations,
    },
    null,
    2
  ) + '\n'
);

// Find previous distinct snapshot and ~30-day baseline from data/history/
const historyFiles = fs
  .readdirSync(historyDir)
  .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
  .sort();

const priorDates = historyFiles.map((f) => f.slice(0, 10)).filter((d) => d < snapshotDate);
const prevDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : null;
const prevHistRows = prevDate
  ? JSON.parse(fs.readFileSync(path.join(historyDir, `${prevDate}.json`), 'utf8')).substations ?? []
  : [];

const target30d = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
const date30d = priorDates.find((d) => d >= target30d) ?? (priorDates.length > 0 ? priorDates[0] : null);
const rows30d = date30d
  ? JSON.parse(fs.readFileSync(path.join(historyDir, `${date30d}.json`), 'utf8')).substations ?? []
  : [];

const weeklyDelta = computeStructuredDelta(prevDate, prevHistRows, snapshotDate, substations);
const rolling30dDelta = computeStructuredDelta(date30d, rows30d, snapshotDate, substations);

const deltaPayload = {
  generated_at: fetchedAt,
  scope_note: 'Regionale netbeheerders (Enexis, Liander, Stedin, Coteq, Rendo, Westland), exclusief TenneT HS.',
  history_snapshots_count: historyFiles.length,
  weekly: weeklyDelta,
  rolling_30d: rolling30dDelta,
};

atomicWrite(
  latestJsonPath,
  JSON.stringify(
    {
      fetched_at: fetchedAt,
      source: 'Netbeheer Nederland Capaciteitskaart (ArcGIS FeatureServer v2, regionale netbeheerders excl. TenneT HS, deduplicated per voedingsgebied_id)',
      scope_note: 'Regionale netbeheerders (excl. TenneT HS)',
      reference_url: 'https://gridopslag.nl/netcongestie-monitor',
      raw_polygon_rows: rawFeatures.length,
      total_substations: substations.length,
      dso_summary: dsoSummary,
      top_15_afname_waitlist_mw: topCongested,
      substations,
    },
    null,
    2
  ) + '\n'
);

atomicWrite(path.join(dataDir, 'substations-latest.csv'), toCsv(substations));
atomicWrite(
  path.join(dataDir, 'dso-summary.json'),
  JSON.stringify(
    {
      fetched_at: fetchedAt,
      scope_note: 'Regionale netbeheerders (excl. TenneT HS)',
      raw_polygon_rows: rawFeatures.length,
      total_substations: substations.length,
      dso_summary: dsoSummary,
    },
    null,
    2
  ) + '\n'
);
atomicWrite(path.join(dataDir, 'delta-latest.json'), JSON.stringify(deltaPayload, null, 2) + '\n');
atomicWrite(path.join(dataDir, 'datapackage.json'), JSON.stringify(buildDataPackage(fetchedAt, substations.length), null, 2) + '\n');

const changelogPath = path.join(dataDir, 'changelog.md');
const diffBlock = buildChangelogBlock(weeklyDelta, substations.length, substations);
const existingChangelog = fs.existsSync(changelogPath)
  ? fs.readFileSync(changelogPath, 'utf8').replace(/^# Netcongestie Weekly Changelog\s*/, '')
  : '';
if (!existingChangelog.startsWith(`## ${snapshotDate}`)) {
  atomicWrite(changelogPath, `# Netcongestie Weekly Changelog\n\n${diffBlock}\n${existingChangelog.trim()}\n`);
}

console.log(`Fetched ${rawFeatures.length} ArcGIS polygons -> deduplicated to ${substations.length} unique regional Dutch substations.`);
console.log(`Archived SCD Type 2 snapshot -> data/history/${snapshotDate}.json (${historyFiles.length} total snapshots).`);
console.table(dsoSummary);
