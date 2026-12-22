#!/usr/bin/env node
/**
 * Builds a deterministic PC4 -> Netbeheer Nederland substation concordance table
 * by spatially joining CBS PC4 2024 polygon centroids (PDOK WFS) against the live
 * Netbeheer Nederland Capaciteitskaart ArcGIS FeatureServer polygons (WGS84).
 *
 * Output: data/pc4-to-substation.json
 * Maintained by https://gridopslag.nl (TW Works)
 */

import fs from 'node:fs';
import path from 'node:path';

const ARCGIS_GEOJSON_URL =
  'https://services.arcgis.com/nSZVuSZjHpEZZbRo/arcgis/rest/services/Capaciteitskaart_elektriciteitsnet_v2_afname/FeatureServer/0/query';
const PDOK_PC4_WFS =
  'https://service.pdok.nl/cbs/postcode4/2024/wfs/v1_0';

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-15) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygon(x, y, rings) {
  if (!rings || rings.length === 0) return false;
  if (!pointInRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(x, y, rings[i])) return false; // hole
  }
  return true;
}

function computeBbox(geom) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  for (const poly of polys) {
    for (const ring of poly) {
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return [minX, minY, maxX, maxY];
}

function geometryCentroid(geom) {
  // Use bounding-box center of the largest outer ring (fast & reliable for Dutch PC4 polygons)
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  let bestRing = null;
  let bestLen = -1;
  for (const poly of polys) {
    if (poly[0] && poly[0].length > bestLen) {
      bestLen = poly[0].length;
      bestRing = poly[0];
    }
  }
  if (!bestRing || bestRing.length === 0) return null;
  let sx = 0, sy = 0;
  for (const [x, y] of bestRing) {
    sx += x;
    sy += y;
  }
  return [sx / bestRing.length, sy / bestRing.length];
}

async function fetchArcgisPolygons() {
  const pageSize = 250;
  let offset = 0;
  const features = [];

  while (true) {
    const params = new URLSearchParams({
      where: "RNB IS NOT NULL AND voedingsgebied_naam <> '0'",
      outFields: 'OBJECTID,voedingsgebied_id,voedingsgebied_naam,RNB',
      returnGeometry: 'true',
      outSR: '4326',
      maxAllowableOffset: '0.0005', // ~50m simplification keeps payload fast & exact for PC4 centroids
      orderByFields: 'OBJECTID ASC',
      resultOffset: String(offset),
      resultRecordCount: String(pageSize),
      f: 'geojson',
    });

    const res = await fetch(`${ARCGIS_GEOJSON_URL}?${params.toString()}`, {
      headers: { 'User-Agent': 'nl-netcongestie-tools/2.1 (+https://gridopslag.nl)' },
    });
    if (!res.ok) throw new Error(`ArcGIS GeoJSON HTTP ${res.status}`);
    const json = await res.json();
    const batch = json.features ?? [];
    for (const f of batch) {
      if (!f.geometry || !f.properties?.voedingsgebied_id) continue;
      features.push({
        id: String(f.properties.voedingsgebied_id).trim(),
        name: String(f.properties.voedingsgebied_naam ?? '').trim(),
        dso: String(f.properties.RNB ?? '').trim(),
        geom: f.geometry,
        bbox: computeBbox(f.geometry),
      });
    }
    if (batch.length < pageSize) break;
    offset += batch.length;
  }
  return features;
}

async function fetchPdokPc4Centroids() {
  const pageSize = 1000;
  let startIndex = 0;
  const pc4s = [];

  while (true) {
    const params = new URLSearchParams({
      service: 'WFS',
      version: '2.0.0',
      request: 'GetFeature',
      typeName: 'postcode4:postcode4',
      count: String(pageSize),
      startIndex: String(startIndex),
      outputFormat: 'application/json',
      srsName: 'EPSG:4326',
    });

    const res = await fetch(`${PDOK_PC4_WFS}?${params.toString()}`, {
      headers: { 'User-Agent': 'nl-netcongestie-tools/2.1 (+https://gridopslag.nl)' },
    });
    if (!res.ok) throw new Error(`PDOK PC4 WFS HTTP ${res.status}`);
    const json = await res.json();
    const batch = json.features ?? [];
    for (const f of batch) {
      const pc4 = String(f.properties?.postcode ?? '').padStart(4, '0');
      if (!/^\d{4}$/.test(pc4) || !f.geometry) continue;
      const centroid = geometryCentroid(f.geometry);
      if (centroid) {
        pc4s.push({ pc4, x: centroid[0], y: centroid[1] });
      }
    }
    if (batch.length < pageSize) break;
    startIndex += batch.length;
  }
  return pc4s;
}

console.log('Fetching ArcGIS substation polygons (WGS84)...');
const substations = await fetchArcgisPolygons();
console.log(`Loaded ${substations.length} substation polygons.`);

console.log('Fetching PDOK CBS PC4 2024 polygons...');
const pc4s = await fetchPdokPc4Centroids();
console.log(`Loaded ${pc4s.length} Dutch PC4 centroids.`);

const mapping = {};
let matched = 0;

for (const p of pc4s) {
  let hit = null;
  for (const s of substations) {
    const [minX, minY, maxX, maxY] = s.bbox;
    if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) continue;
    const polys = s.geom.type === 'Polygon' ? [s.geom.coordinates] : s.geom.coordinates;
    let inside = false;
    for (const poly of polys) {
      if (pointInPolygon(p.x, p.y, poly)) {
        inside = true;
        break;
      }
    }
    if (inside) {
      hit = { voedingsgebied_id: s.id, voedingsgebied_naam: s.name, dso: s.dso };
      break;
    }
  }
  if (hit) {
    mapping[p.pc4] = hit;
    matched += 1;
  }
}

const outPath = path.resolve('data/pc4-to-substation.json');
atomicWrite(
  outPath,
  JSON.stringify(
    {
      generated_at: new Date().toISOString(),
      source: 'Spatial join: PDOK CBS PC4 2024 WFS centroids x Netbeheer Nederland Capaciteitskaart ArcGIS v2 polygons (EPSG:4326)',
      total_pc4_checked: pc4s.length,
      total_pc4_matched: matched,
      coverage_pct: Number(((matched / Math.max(1, pc4s.length)) * 100).toFixed(1)),
      mapping,
    },
    null,
    2
  ) + '\n'
);

console.log(`Spatial join complete: matched ${matched}/${pc4s.length} PC4s (${((matched / Math.max(1, pc4s.length)) * 100).toFixed(1)}%) -> ${outPath}`);
