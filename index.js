const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const polygonClipping = require('polygon-clipping');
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

  static polygonAreaAbs(coords) {
    if (!Array.isArray(coords) || coords.length < 3) return 0;
    let area = 0;
    for (let i = 0; i < coords.length - 1; i += 1) {
      const [x1, y1] = coords[i];
      const [x2, y2] = coords[i + 1];
      area += (x1 * y2) - (x2 * y1);
    }
    return Math.abs(area / 2);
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

  static detectType(name) {
    const n = ` ${String(name || '').toUpperCase()} `;
    if (n.includes(' APP ')) return 'APP';
    if (n.includes(' CTA ') || n.includes(' CTR ')) return 'CTR';
    return null;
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
    const grouped = new Map();

    for (const row of rows) {
      if (!this.isTargetCenter(row.airspace_center)) continue;
      const type = this.detectType(row._name_filled);
      if (!type) continue;

      const key = this.makeGroupKey(row);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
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

  static toMultiPolygonCoords(geometryCoords) {
    if (!Array.isArray(geometryCoords) || !geometryCoords.length) return [];
    if (!Array.isArray(geometryCoords[0])) return [];
    if (!Array.isArray(geometryCoords[0][0])) return [];
    if (!Array.isArray(geometryCoords[0][0][0])) {
      return [geometryCoords];
    }
    return geometryCoords;
  }

  static mergeByUnion(items) {
    const byIcao = new Map();
    for (const item of items) {
      if (!byIcao.has(item.icao)) byIcao.set(item.icao, []);
      byIcao.get(item.icao).push(item);
    }

    const merged = [];

    for (const [icao, list] of byIcao.entries()) {
      let unionCoords = null;

      for (const item of list) {
        const poly = [item.coordinates];
        if (!unionCoords) {
          unionCoords = poly;
          continue;
        }
        try {
          unionCoords = polygonClipping.union(unionCoords, poly);
        } catch (err) {
          // 单个几何异常时保底继续，避免全量中断
          continue;
        }
      }

      if (!unionCoords || !unionCoords.length) continue;

      const multi = SectorGeneratorService.toMultiPolygonCoords(unionCoords);
      let mainRing = null;
      let maxArea = -1;
      for (const polygon of multi) {
        if (!polygon.length) continue;
        const outer = polygon[0];
        const area = GeoMath.polygonAreaAbs(outer);
        if (area > maxArea) {
          maxArea = area;
          mainRing = outer;
        }
      }
      if (!mainRing || mainRing.length < 4) continue;

      merged.push({
        icao,
        name: icao,
        coordinates: multi.length === 1 ? multi[0] : multi,
        main_coordinates: mainRing,
        geometry_type: multi.length === 1 ? 'Polygon' : 'MultiPolygon',
        geometry: multi.length === 1
          ? { type: 'Polygon', coordinates: multi[0] }
          : { type: 'MultiPolygon', coordinates: multi },
      });
    }

    return merged;
  }

  build(rows) {
    const grouped = ControlledAirspaceGrouper.group(rows);
    const rawItems = [];

    for (const groupRows of grouped.values()) {
      if (!groupRows.length) continue;

      const center = String(groupRows[0].airspace_center || '').trim().toUpperCase();
      const type = ControlledAirspaceGrouper.detectType(groupRows[0]._name_filled);
      if (!center || !type) continue;

      const name = `${center}_${type}`;
      const coordinates = this.geometryBuilder.buildCoordinates(groupRows);
      if (coordinates.length < 4) continue;

      rawItems.push({
        icao: name,
        name,
        coordinates,
      });
    }

    const merged = SectorGeneratorService.mergeByUnion(rawItems);
    const app = merged.map((item) => {
      const feature = {
        type: 'Feature',
        properties: {
          icao: item.icao,
          name: item.name,
        },
        geometry: item.geometry,
      };
      return {
        type: 'app',
        icao: item.icao,
        name: item.name,
        geojson: {
          type: 'FeatureCollection',
          features: [feature],
        },
      };
    });
    const geojson = {
      type: 'FeatureCollection',
      features: merged.map((item) => ({
        type: 'Feature',
        properties: {
          icao: item.icao,
          name: item.name,
        },
        geometry: item.geometry,
      })),
    };

    return { app, geojson, rawCount: rawItems.length };
  }
}

async function main() {
  const config = new AppConfig();
  const outputService = new FileOutputService(config);
  const repository = new AirspaceRepository(config);
  const generator = new SectorGeneratorService(config);

  outputService.ensureDistDir();

  const rows = await repository.readControlledAirspace();
  const { app, geojson, rawCount } = generator.build(rows);

  outputService.writeJson(app, geojson);

  console.log(`读取记录数: ${rows.length}`);
  console.log(`初始扇区数(含重复边框): ${rawCount}`);
  console.log(`最终扇区数(每个APP/CTR union后): ${app.length}`);
  console.log(`已输出: ${config.appJsonPath}`);
  console.log(`已输出: ${config.geoJsonPath}`);
}

main().catch((err) => {
  console.error('生成失败:', err.message);
  process.exit(1);
});
