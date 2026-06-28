const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config();

class AppConfig {
  constructor() {
    this.dbPath = process.env.DB_PATH;
    this.distDir = path.join(__dirname, 'dist');
    this.appJsonPath = path.join(this.distDir, 'app.json');
    this.geoJsonPath = path.join(this.distDir, 'app.geojson');
    this.arcStepDeg = 5;
    this.nmToM = 1852;
  }
}

class FileOutputService {
  constructor(config) {
    this.config = config;
  }

  ensureDistDir() {
    if (!fs.existsSync(this.config.distDir)) {
      fs.mkdirSync(this.config.distDir, { recursive: true });
    }
  }

  writeJson(appData, geojsonData) {
    fs.writeFileSync(this.config.appJsonPath, JSON.stringify(appData, null, 2));
    fs.writeFileSync(this.config.geoJsonPath, JSON.stringify(geojsonData, null, 2));
  }

  writeLists(appData) {
    const ctrList = appData.filter(s => s.icao.endsWith('_CTR')).map(s => s.icao);
    const appList = appData.filter(s => s.icao.endsWith('_APP')).map(s => s.icao);
    fs.writeFileSync(
      path.join(this.config.distDir, 'CTR_list.txt'),
      ctrList.join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(this.config.distDir, 'APP_list.txt'),
      appList.join('\n') + '\n'
    );
    return { ctrCount: ctrList.length, appCount: appList.length };
  }
}

class AirspaceRepository {
  constructor(config) {
    this.config = config;
  }

  async readControlledAirspace() {
    const dbFile = path.resolve(__dirname, this.config.dbPath);
    if (!fs.existsSync(dbFile)) {
      throw new Error(`数据库文件不存在: ${dbFile}`);
    }

    const db = new sqlite3.Database(dbFile, sqlite3.OPEN_READONLY);
    const sql = `
      SELECT * FROM tbl_controlled_airspace
      ORDER BY
        COALESCE(area_code, ''),
        COALESCE(icao_code, ''),
        COALESCE(airspace_type, ''),
        COALESCE(airspace_center, ''),
        COALESCE(multiple_code, ''),
        COALESCE(seqno, 0)
    `;

    try {
      const rows = await new Promise((resolve, reject) => {
        db.all(sql, (err, result) => {
          if (err) return reject(err);
          resolve(result || []);
        });
      });
      return rows;
    } finally {
      db.close();
    }
  }
}

class GeoMath {
  static deg2rad(d) {
    return (d * Math.PI) / 180;
  }

  static rad2deg(r) {
    return (r * 180) / Math.PI;
  }

  static normalizeLon(lon) {
    let x = lon;
    while (x > 180) x -= 360;
    while (x < -180) x += 360;
    return x;
  }

  static initialBearing(lat1, lon1, lat2, lon2) {
    const p1 = this.deg2rad(lat1);
    const p2 = this.deg2rad(lat2);
    const dl = this.deg2rad(lon2 - lon1);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (this.rad2deg(Math.atan2(y, x)) + 360) % 360;
  }

  static destinationPoint(lat, lon, bearingDeg, distanceM) {
    const R = 6371000;
    const br = this.deg2rad(bearingDeg);
    const d = distanceM / R;
    const p1 = this.deg2rad(lat);
    const l1 = this.deg2rad(lon);

    const sinP2 = Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br);
    const p2 = Math.asin(Math.max(-1, Math.min(1, sinP2)));
    const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));

    return [this.rad2deg(p2), this.normalizeLon(this.rad2deg(l2))];
  }

  static haversineDistanceM(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const p1 = this.deg2rad(lat1);
    const p2 = this.deg2rad(lat2);
    const dp = this.deg2rad(lat2 - lat1);
    const dl = this.deg2rad(lon2 - lon1);
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }
}

class ControlledAirspaceGrouper {
  static fillForwardName(rows) {
    let carry = '';
    for (const row of rows) {
      const raw = String(row.controlled_airspace_name || '').trim();
      if (raw) carry = raw;
      row._name_filled = carry;
    }
  }

  static isTargetCenter(center) {
    const c = String(center || '').trim().toUpperCase();
    return c.startsWith('Z') || c.startsWith('VHHH') || c.startsWith('VHMC');
  }

  // Returns 'CTR', 'APP', or 'TMA' (TMA is kept distinct for dedup logic).
  static detectRawType(name) {
    const n = ` ${String(name || '').toUpperCase()} `;
    if (n.includes(' CTA ') || n.includes(' CTR ')) return 'CTR';
    if (n.includes(' TMA ')) return 'TMA';
    if (n.includes(' APP ') || n.includes(' APPROACH ')) return 'APP';
    return null;
  }

  // Returns true if the name contains a trailing sector-code token → 分扇 record.
  // e.g. "BEIJING APP CTL ZBAAAP03S", "ZHUHAI TMA ZGJDTM07", "GUANGZHOU CTA ZGGGAR29" → true
  //      "ZHUHAI TMA", "BEIJING APPROACH CONTROL AREA", "BEIJING CTA" → false
  static hasSectorCode(name) {
    const words = String(name || '').toUpperCase().split(/\s+/);
    return words.some(w =>
      w.length >= 5 && /\d/.test(w) && (/^Z[A-Z]{3}/.test(w) || /^VH[A-Z]{2}/.test(w))
    );
  }

  // Extracts the 4-char ICAO prefix from a sector code token in a 分扇 name.
  // "ZHUHAI TMA ZGJDTM07" → "ZGJD", "BEIJING APP CTL ZBAAAP03S" → "ZBAA"
  static extractSectorIcao(name) {
    const words = String(name || '').toUpperCase().split(/\s+/);
    const token = words.find(w =>
      w.length >= 5 && /\d/.test(w) && (/^Z[A-Z]{3}/.test(w) || /^VH[A-Z]{2}/.test(w))
    );
    if (!token) return null;
    const m = token.match(/^(Z[A-Z]{3}|VH[A-Z]{2})/);
    return m ? m[1] : null;
  }

  // Strips the sector-code token from a 分扇 name to get the base airspace name.
  // "ZHUHAI TMA ZGJDTM07" → "ZHUHAI TMA", "GUANGZHOU CTA ZGGGAR29" → "GUANGZHOU CTA"
  static getBaseName(name) {
    const words = String(name || '').toUpperCase().split(/\s+/);
    return words
      .filter(w => !(w.length >= 5 && /\d/.test(w) && (/^Z[A-Z]{3}/.test(w) || /^VH[A-Z]{2}/.test(w))))
      .join(' ')
      .trim();
  }

  static makeGroupKey(row) {
    return [
      row._name_filled || '',
      row.airspace_type || '',
      row.airspace_center || '',
      row.multiple_code || '',
    ].join('|');
  }

  static group(rows) {
    this.fillForwardName(rows);

    // First pass: build (center|type|baseName) → derived ICAO from 分扇 sector-code tokens.
    // This lets us name "ZHUHAI TMA" as ZGJD_APP instead of ZGSZ_APP when airspace_center
    // is the controlling facility (ZGSZ) but the actual airspace belongs to another ICAO (ZGJD).
    const subSectorIcaoMap = new Map();
    for (const row of rows) {
      if (!this.isTargetCenter(row.airspace_center)) continue;
      if (row.multiple_code === null || row.multiple_code === 'Z') continue;
      if (!this.hasSectorCode(row._name_filled)) continue;
      const derived = this.extractSectorIcao(row._name_filled);
      if (!derived) continue;
      const center = String(row.airspace_center || '').trim().toUpperCase();
      const baseName = this.getBaseName(row._name_filled);
      const mapKey = `${center}|${row.airspace_type || ''}|${baseName}`;
      if (!subSectorIcaoMap.has(mapKey)) subSectorIcaoMap.set(mapKey, derived);
    }

    const grouped = new Map();

    for (const row of rows) {
      if (!this.isTargetCenter(row.airspace_center)) continue;
      // Only 'Z' (complete boundary) and null (standalone, no sub-sectors) are 合扇.
      // 'A'–'Y' are always 分扇 sub-components.
      if (row.multiple_code !== null && row.multiple_code !== 'Z') continue;
      const rawType = this.detectRawType(row._name_filled);
      if (!rawType) continue;
      // Belt-and-suspenders: also drop any record whose name contains an embedded sector code.
      if (this.hasSectorCode(row._name_filled)) continue;

      const key = this.makeGroupKey(row);
      if (!grouped.has(key)) {
        const center = String(row.airspace_center || '').trim().toUpperCase();
        const nameUpper = String(row._name_filled || '').toUpperCase().trim();
        const mapKey = `${center}|${row.airspace_type || ''}|${nameUpper}`;
        const derivedCenter = subSectorIcaoMap.get(mapKey) || center;
        grouped.set(key, {
          rows: [],
          rawType,
          name: row._name_filled,
          center: derivedCenter,
          multipleCode: row.multiple_code,
        });
      }
      grouped.get(key).rows.push(row);
    }

    return grouped;
  }
}

class AirspaceGeometryBuilder {
  constructor(config) {
    this.config = config;
  }

  parseNum(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  classifyBoundaryVia(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (!s) return 'G';
    const c = s[0];
    if (['G', 'H', 'L', 'R', 'C'].includes(c)) return c;
    return 'G';
  }

  appendCoord(coords, point) {
    if (!coords.length) {
      coords.push(point);
      return;
    }
    const last = coords[coords.length - 1];
    if (Math.abs(last[0] - point[0]) < 1e-9 && Math.abs(last[1] - point[1]) < 1e-9) return;
    coords.push(point);
  }

  buildCoordinates(rows) {
    const pts = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const lat = this.parseNum(row.latitude);
      const lon = this.parseNum(row.longitude);
      if (lat === null || lon === null) continue;

      this.appendCoord(pts, [Number(lon.toFixed(6)), Number(lat.toFixed(6))]);
      if (i === rows.length - 1) break;

      const next = rows[i + 1];
      const nLat = this.parseNum(next.latitude);
      const nLon = this.parseNum(next.longitude);
      if (nLat === null || nLon === null) continue;

      const via = this.classifyBoundaryVia(row.boundary_via);

      if (via === 'L' || via === 'R') {
        const oLat = this.parseNum(row.arc_origin_latitude);
        const oLon = this.parseNum(row.arc_origin_longitude);
        if (oLat === null || oLon === null) {
          this.appendCoord(pts, [Number(nLon.toFixed(6)), Number(nLat.toFixed(6))]);
          continue;
        }

        const nm = this.parseNum(row.arc_distance);
        const radiusM = nm && nm > 0
          ? nm * this.config.nmToM
          : GeoMath.haversineDistanceM(oLat, oLon, lat, lon);
        if (!radiusM || !Number.isFinite(radiusM) || radiusM <= 0) {
          this.appendCoord(pts, [Number(nLon.toFixed(6)), Number(nLat.toFixed(6))]);
          continue;
        }

        const b0 = GeoMath.initialBearing(oLat, oLon, lat, lon);
        const b1 = GeoMath.initialBearing(oLat, oLon, nLat, nLon);
        const clockwise = via === 'R';
        const sweep = clockwise ? ((b1 - b0 + 360) % 360) : ((b0 - b1 + 360) % 360);

        let t = this.config.arcStepDeg;
        while (t < sweep) {
          const b = clockwise ? ((b0 + t) % 360) : ((b0 - t + 360) % 360);
          const [aLat, aLon] = GeoMath.destinationPoint(oLat, oLon, b, radiusM);
          this.appendCoord(pts, [Number(aLon.toFixed(6)), Number(aLat.toFixed(6))]);
          t += this.config.arcStepDeg;
        }

        this.appendCoord(pts, [Number(nLon.toFixed(6)), Number(nLat.toFixed(6))]);
        continue;
      }

      if (via === 'C') {
        const oLat = this.parseNum(row.arc_origin_latitude);
        const oLon = this.parseNum(row.arc_origin_longitude);
        const nm = this.parseNum(row.arc_distance);
        if (oLat !== null && oLon !== null && nm && nm > 0) {
          const radiusM = nm * this.config.nmToM;
          for (let a = 0; a < 360; a += this.config.arcStepDeg) {
            const [cLat, cLon] = GeoMath.destinationPoint(oLat, oLon, a, radiusM);
            this.appendCoord(pts, [Number(cLon.toFixed(6)), Number(cLat.toFixed(6))]);
          }
          if (pts.length) this.appendCoord(pts, pts[0]);
        }
        continue;
      }

      this.appendCoord(pts, [Number(nLon.toFixed(6)), Number(nLat.toFixed(6))]);
    }

    if (pts.length >= 3) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (Math.abs(first[0] - last[0]) > 1e-9 || Math.abs(first[1] - last[1]) > 1e-9) {
        pts.push([first[0], first[1]]);
      }
    }

    return pts;
  }
}

class SectorGeneratorService {
  constructor(config) {
    this.config = config;
    this.geometryBuilder = new AirspaceGeometryBuilder(config);
  }

  build(rows) {
    const grouped = ControlledAirspaceGrouper.group(rows);

    // Step 1: Build one polygon per DB group. airspace_center is the correct ICAO for 合扇 records.
    const rawItems = [];
    for (const { rows: groupRows, rawType, center, multipleCode } of grouped.values()) {
      if (!groupRows.length) continue;

      const icao = center;
      if (!icao) continue;

      const ring = this.geometryBuilder.buildCoordinates(groupRows);
      if (ring.length < 4) continue;

      rawItems.push({ icao, rawType, ring, multipleCode });
    }

    // Step 2: Find ICAOs that have at least one explicit APP record.
    const icaosWithExplicitApp = new Set(
      rawItems.filter(g => g.rawType === 'APP').map(g => g.icao)
    );

    // Step 3: Drop TMA records for airports that already have an explicit APP record.
    // Lone TMA records (no matching APP) are promoted to APP.
    const afterTmaDedup = rawItems.filter(g =>
      !(g.rawType === 'TMA' && icaosWithExplicitApp.has(g.icao))
    );

    // Step 4: When the same output key (e.g. ZBAA_CTR) has both a multi='Z' record and a
    // multi=null record (different airspace_type, same center), keep only the 'Z' record.
    // This drops subordinate airport CTR / military zones that share the center ICAO.
    const byOutputKey = new Map();
    for (const g of afterTmaDedup) {
      const outputType = g.rawType === 'CTR' ? 'CTR' : 'APP';
      const k = `${g.icao}_${outputType}`;
      if (!byOutputKey.has(k)) byOutputKey.set(k, []);
      byOutputKey.get(k).push(g);
    }
    const filtered = [];
    for (const items of byOutputKey.values()) {
      const hasZ = items.some(i => i.multipleCode === 'Z');
      filtered.push(...items.filter(i => !hasZ || i.multipleCode === 'Z'));
    }

    // Step 5: Assign output type and collect rings per sector key.
    const sectorMap = new Map(); // "ZBAA_APP" → ring[]
    for (const g of filtered) {
      const outputType = g.rawType === 'CTR' ? 'CTR' : 'APP';
      const sectorKey = `${g.icao}_${outputType}`;
      if (!sectorMap.has(sectorKey)) sectorMap.set(sectorKey, []);
      sectorMap.get(sectorKey).push(g.ring);
    }

    // Step 5: Build app.json and app.geojson output.
    const app = [];
    const allFeatures = [];

    for (const [sectorKey, rings] of sectorMap.entries()) {
      const features = rings.map(ring => ({
        type: 'Feature',
        properties: { icao: sectorKey, name: sectorKey },
        geometry: { type: 'Polygon', coordinates: [ring] },
      }));

      app.push({
        type: 'app',
        icao: sectorKey,
        name: sectorKey,
        geojson: {
          type: 'FeatureCollection',
          features,
        },
      });

      allFeatures.push(...features);
    }

    const geojson = {
      type: 'FeatureCollection',
      features: allFeatures,
    };

    return { app, geojson, rawCount: rawItems.length, filteredCount: afterTmaDedup.length };
  }
}

async function main() {
  const config = new AppConfig();
  const outputService = new FileOutputService(config);
  const repository = new AirspaceRepository(config);
  const generator = new SectorGeneratorService(config);

  outputService.ensureDistDir();

  const rows = await repository.readControlledAirspace();
  const { app, geojson, rawCount, filteredCount } = generator.build(rows);

  outputService.writeJson(app, geojson);
  const { ctrCount, appCount } = outputService.writeLists(app);

  console.log(`读取记录数: ${rows.length}`);
  console.log(`原始扇区数: ${rawCount}`);
  console.log(`去重后扇区数(TMA被对应APP覆盖后): ${filteredCount}`);
  console.log(`最终输出扇区数(按ICAO_TYPE合并): ${app.length} (CTR: ${ctrCount}, APP: ${appCount})`);
  console.log(`已输出: ${config.appJsonPath}`);
  console.log(`已输出: ${config.geoJsonPath}`);
  console.log(`已输出: dist/CTR_list.txt (${ctrCount} 条)`);
  console.log(`已输出: dist/APP_list.txt (${appCount} 条)`);
}

main().catch((err) => {
  console.error('生成失败:', err.message);
  process.exit(1);
});
