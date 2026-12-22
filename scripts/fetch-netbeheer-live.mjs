#!/usr/bin/env node
/**
 * Live fetcher & historical diff engine for the official Netbeheer Nederland Capaciteitskaart
 * (via Esri NL ArcGIS REST FeatureServer, ~1,087 Dutch substations / voedingsgebieden).
 *
 * Outputs:
 *   - data/substations-latest.json
 *   - data/substations-latest.csv
 *   - data/dso-summary.json
 *   - data/changelog.md (diff vs previous snapshot)
 *
 * Maintained by https://gridopslag.nl/netcongestie-monitor (TW Works)
 */

import fs from 'node:fs';
import path from 'node:path';

const LAYER_URL =
  'https://services.arcgis.com/nSZVuSZjHpEZZbRo/arcgis/rest/services/Capaciteitskaart_elektriciteitsnet_v2_afname/FeatureServer/0/query';

// Verified directly from ArcGIS layer drawingInfo.renderer.valueExpression
const STATUS_CODE_MAP = {
  0: 'beschikbaar',
  1: 'geel',
  2: 'oranje',
  3: 'rood',
};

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
      headers: { 'User-Agent': 'nl-netcongestie-tools/2.0 (+https://gridopslag.nl/netcongestie-monitor)' },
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

function buildDiff(prevRows, nextRows, snapshotDate) {
  if (!Array.isArray(prevRows) || prevRows.length === 0) {
    return [
      `## ${snapshotDate} (Initial Live Snapshot)`,
      '',
      `- Substations captured: **${nextRows.length}**`,
      `- Total afname waitlist: **${nextRows.reduce((a, r) => a + r.wachtrij_afname_verzoeken, 0).toLocaleString('en-US')} requests** (${nextRows.reduce((a, r) => a + r.wachtrij_afname_mw, 0).toFixed(1)} MW)`,
      `- Total teruglevering waitlist: **${nextRows.reduce((a, r) => a + r.wachtrij_invoeding_verzoeken, 0).toLocaleString('en-US')} requests** (${nextRows.reduce((a, r) => a + r.wachtrij_invoeding_mw, 0).toFixed(1)} MW)`,
      '',
    ].join('\n');
  }

  const prevMap = new Map(prevRows.map((r) => [`${r.dso}::${r.voedingsgebied_id}`, r]));
  const statusFlips = [];
  let deltaRequests = 0;
  let deltaMw = 0;

  for (const r of nextRows) {
    const p = prevMap.get(`${r.dso}::${r.voedingsgebied_id}`);
    if (!p) continue;
    deltaRequests += r.wachtrij_afname_verzoeken - p.wachtrij_afname_verzoeken;
    deltaMw += r.wachtrij_afname_mw - p.wachtrij_afname_mw;
    if (p.afname_status !== r.afname_status || p.opwek_status !== r.opwek_status) {
      statusFlips.push(
        `- **${r.voedingsgebied_naam}** (${r.dso}): afname ${p.afname_status} -> ${r.afname_status}, opwek ${p.opwek_status} -> ${r.opwek_status}`
      );
    }
  }

  const lines = [
    `## ${snapshotDate}`,
    '',
    `- Substations tracked: **${nextRows.length}**`,
    `- Net change in afname waitlist: **${deltaRequests >= 0 ? '+' : ''}${deltaRequests} requests** (${deltaMw >= 0 ? '+' : ''}${deltaMw.toFixed(1)} MW)`,
    `- Status flips: **${statusFlips.length}**`,
  ];
  if (statusFlips.length > 0) {
    lines.push('', ...statusFlips.slice(0, 30));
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

function statusSeverity(status) {
  return { onbekend: 0, beschikbaar: 1, geel: 2, oranje: 3, rood: 4 }[status] ?? 0;
}

function deduplicateSubstations(rawRows) {
  // ArcGIS Capaciteitskaart stores multiple map polygons per voedingsgebied_id.
  // Deduplicate by (dso, voedingsgebied_id) so waitlists and MW are never double-counted.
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
  return [...byKey.values()].sort((a, b) => b.wachtrij_afname_mw - a.wachtrij_afname_mw);
}

const dataDir = path.resolve('data');
fs.mkdirSync(dataDir, { recursive: true });

const latestJsonPath = path.join(dataDir, 'substations-latest.json');
let previousRows = [];
if (fs.existsSync(latestJsonPath)) {
  try {
    previousRows = JSON.parse(fs.readFileSync(latestJsonPath, 'utf8')).substations ?? [];
  } catch {
    previousRows = [];
  }
}

const snapshotDate = new Date().toISOString().slice(0, 10);
const rawFeatures = await fetchAllSubstations();
const substations = deduplicateSubstations(rawFeatures);
const dsoSummary = summarizeByDso(substations);

const topCongested = [...substations]
  .sort((a, b) => b.wachtrij_afname_mw - a.wachtrij_afname_mw)
  .slice(0, 15);

fs.writeFileSync(
  latestJsonPath,
  JSON.stringify(
    {
      fetched_at: new Date().toISOString(),
      source: 'Netbeheer Nederland Capaciteitskaart (ArcGIS FeatureServer v2, deduplicated per voedingsgebied_id)',
      reference_url: 'https://gridopslag.nl/netcongestie-monitor',
      raw_polygon_rows: rawFeatures.length,
      total_substations: substations.length,
      dso_summary: dsoSummary,
      top_15_afname_waitlist_mw: topCongested,
      substations,
    },
    null,
    2
  ) + '\n',
  'utf8'
);

fs.writeFileSync(path.join(dataDir, 'substations-latest.csv'), toCsv(substations), 'utf8');
fs.writeFileSync(
  path.join(dataDir, 'dso-summary.json'),
  JSON.stringify({ fetched_at: new Date().toISOString(), raw_polygon_rows: rawFeatures.length, total_substations: substations.length, dso_summary: dsoSummary }, null, 2) + '\n',
  'utf8'
);

const changelogPath = path.join(dataDir, 'changelog.md');
const diffBlock = buildDiff(previousRows, substations, snapshotDate);
const existingChangelog = fs.existsSync(changelogPath)
  ? fs.readFileSync(changelogPath, 'utf8').replace(/^# Netcongestie Weekly Changelog\s*/, '')
  : '';
fs.writeFileSync(changelogPath, `# Netcongestie Weekly Changelog\n\n${diffBlock}\n${existingChangelog.trim()}\n`, 'utf8');

console.log(`Fetched ${rawFeatures.length} ArcGIS polygons -> deduplicated to ${substations.length} unique Dutch substations.`);
console.table(dsoSummary);
