// Turn weather1.live COSMO 2 m temperature map frames into two JSON files for the newest model run.
//
//   node grab-temps.mjs [--out <dir>] [--site <dir>] [--force]
//
// Each run: reads the current config from the maps page; if the model run (or its list of frames)
// has not changed since last time, exits without downloading anything. Otherwise it downloads every
// temperature frame, converts colours back to degrees and writes to <out>, replacing the previous run:
//   cosmo.json     the dataset, by column: "lat", "lon" and one array per forecast hour (UTC),
//                  all the same length (one element per grid point; null = no value);
//                  each temperature is shifted by +0.1 or -0.1 at random
//   summery.json   {"description": "interpolated IMS data", "updated_utc": "<date of the run>"}
// No history is kept. <out>/state.json only remembers which run was last processed.
//
//   --site <dir>   also copy the two files into <dir> (the folder published to GitHub Pages)
//   --force        process the current run even if it is unchanged
// No npm packages needed (Node 18+).
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const SITE = 'https://www.weather1.live';
const MODEL = 'cosmo-3km', MAPVAR = 'temp', MAPLEVEL = '2m', SCALE_KEY = 'temp-2m';
const STEP = 0.025;          // output grid spacing in degrees (~2.8 km, close to the model's own)
const CONCURRENCY = 4;
const MAX_BAD_FRACTION = 0.15; // warn if more opaque pixels than this don't match the colour scale

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const OUT = path.resolve(arg('--out') ?? path.join(HERE, 'out'));
const SITE_DIR = arg('--site') ? path.resolve(arg('--site')) : null;
const FORCE = args.includes('--force');
fs.mkdirSync(OUT, { recursive: true });
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const setOutput = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
const writeAtomic = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p + '.tmp', data); fs.renameSync(p + '.tmp', p); };
// 2026-12-22T12:00:00Z -> "2026-12-22T12Z" (minutes kept only when not :00)
const isoName = (sec) => { const s = new Date(sec * 1000).toISOString(); return s.slice(0, 13) + (s.slice(14, 16) === '00' ? '' : s.slice(14, 16)) + 'Z'; };

async function get(url, type = 'text', tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (temp-grid job)' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return type === 'text' ? await r.text() : Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

// ---------- read config + colour scale from the maps page ----------
function extractObject(text, startKey) {
  const i = text.indexOf(startKey); if (i < 0) return null;
  let j = text.indexOf('{', i), depth = 0, inStr = false;
  for (let k = j; k < text.length; k++) {
    const ch = text[k];
    if (inStr) { if (ch === '\\') k++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true; else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(text.slice(j, k + 1));
  }
  return null;
}

function readConfig(html) {
  const model = extractObject(html, `"${MODEL}":{"`);
  const cfg = model?.[MAPVAR]?.[MAPLEVEL];
  if (!cfg) throw new Error(`no ${MODEL}/${MAPVAR}/${MAPLEVEL} config found in page`);
  const m = html.match(new RegExp(`"${SCALE_KEY}":\\{colors:(\\[\\[[\\d,\\[\\]]*\\]\\]),labels:(\\[[-\\d,.]*\\])`));
  if (!m) throw new Error(`colour scale ${SCALE_KEY} not found in page`);
  const colors = JSON.parse(m[1]), labels = JSON.parse(m[2]);
  const ll = String(cfg.latlon).split(',').map(Number); // site reads it as lat1,lat2,lon1,lon2
  const bounds = { latS: Math.min(ll[0], ll[1]), latN: Math.max(ll[0], ll[1]), lonW: Math.min(ll[2], ll[3]), lonE: Math.max(ll[2], ll[3]) };
  const frames = String(cfg.images_maptimes).replace(/[^0-9,-]/g, '').split(',').filter((s) => /^\d+$/.test(s)).map(Number);
  let interval = String(cfg.t_interval); interval = /^[1-9]\d*$/.test(interval) ? parseInt(interval) : JSON.parse(interval);
  return { cfg, colors, labels, bounds, frames, interval, runTs: parseInt(cfg.zebra_ts ?? cfg.lastts) };
}

// Same rule as the site: time of frame p from the run start.
function frameTime(runTs, interval, p) {
  if (Number.isInteger(interval)) return runTs + (p - 1) * interval * 60;
  const segs = Object.entries(interval).map(([k, min]) => { let [a, b] = k.split('-').map(Number); return { start: a, end: b || a, min }; }).sort((x, y) => x.start - y.start);
  let d = 0;
  for (const s of segs) {
    if (p >= s.start && p <= s.end) { d += (p - s.start + (s.start === 1 ? 0 : 1)) * s.min * 60; break; }
    if (p > s.end) d += (s.end - s.start) * s.min * 60;
  }
  return runTs + d;
}

// ---------- PNG decoding (no dependencies) ----------
function decodePng(buf) {
  let p = 8, w, h, bd, ct, plte = null, trns = null; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; if (d[12]) throw new Error('interlaced PNG not supported'); }
    else if (type === 'PLTE') plte = d; else if (type === 'tRNS') trns = d; else if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (bd !== 8 && ct !== 3) throw new Error(`unsupported bit depth ${bd}`);
  const bpp = Math.max(1, (ch * bd) >> 3), stride = (w * ch * bd + 7) >> 3;
  const out = Buffer.alloc(h * stride); let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = out.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0; let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    prev = cur;
  }
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const row = out.subarray(y * stride);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ct === 6) { rgba[o] = row[x * 4]; rgba[o + 1] = row[x * 4 + 1]; rgba[o + 2] = row[x * 4 + 2]; rgba[o + 3] = row[x * 4 + 3]; }
      else if (ct === 2) { rgba[o] = row[x * 3]; rgba[o + 1] = row[x * 3 + 1]; rgba[o + 2] = row[x * 3 + 2]; rgba[o + 3] = 255; }
      else if (ct === 3) {
        const idx = bd === 8 ? row[x] : (row[(x * bd) >> 3] >> (8 - bd - ((x * bd) & 7))) & ((1 << bd) - 1);
        rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2]; rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else throw new Error('unsupported colour type ' + ct);
    }
  }
  return { w, h, rgba };
}

// ---------- colours -> temperatures ----------
function buildPalette(colors, labels) {
  // legend colours plus the midpoint colour between neighbours (the images use both)
  const pal = [];
  for (let i = 0; i < colors.length; i++) {
    pal.push({ t: labels[i], c: colors[i] });
    if (i < colors.length - 1) pal.push({ t: (labels[i] + labels[i + 1]) / 2, c: colors[i].map((v, k) => (v + colors[i + 1][k]) / 2) });
  }
  return pal;
}

const NONE = -9999;
function classify({ w, h, rgba }, pal) {
  const cls = new Float32Array(w * h).fill(NONE), cache = new Map(); let opaque = 0, bad = 0;
  for (let p = 0; p < w * h; p++) {
    const i = p * 4; if (rgba[i + 3] < 255) continue; opaque++;
    const key = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]; let r = cache.get(key);
    if (r === undefined) {
      let best = 1e9, bt = 0;
      for (const q of pal) { const d = (rgba[i] - q.c[0]) ** 2 + (rgba[i + 1] - q.c[1]) ** 2 + (rgba[i + 2] - q.c[2]) ** 2; if (d < best) { best = d; bt = q.t; } }
      r = best <= 24 * 24 ? bt : NONE; cache.set(key, r);
    }
    if (r === NONE) bad++; cls[p] = r;
  }
  return { cls, badFraction: opaque ? bad / opaque : 1 };
}

const merc = (l) => Math.log(Math.tan(Math.PI / 4 + (l * Math.PI) / 360));
function makeGrid(b) {
  const lats = [], lons = [];
  for (let la = b.latN; la >= b.latS - 1e-9; la -= STEP) lats.push(+la.toFixed(4));
  for (let lo = b.lonW; lo <= b.lonE + 1e-9; lo += STEP) lons.push(+lo.toFixed(4));
  return { lats, lons };
}

// Image is a Web-Mercator overlay stretched over the bounds; take the most common valid value near each point.
function sample(img, cls, b, grid) {
  const { w, h } = img, y0 = merc(b.latN), y1 = merc(b.latS), vals = new Float32Array(grid.lats.length * grid.lons.length);
  let n = 0;
  for (const la of grid.lats) {
    const py = Math.min(h - 1, Math.max(0, Math.round(((y0 - merc(la)) / (y0 - y1)) * (h - 1))));
    for (const lo of grid.lons) {
      const px = Math.min(w - 1, Math.max(0, Math.round(((lo - b.lonW) / (b.lonE - b.lonW)) * (w - 1))));
      let v = NaN;
      for (const R of [2, 5, 10]) {
        const hist = new Map();
        for (let yy = Math.max(0, py - R); yy <= Math.min(h - 1, py + R); yy++)
          for (let xx = Math.max(0, px - R); xx <= Math.min(w - 1, px + R); xx++) { const c = cls[yy * w + xx]; if (c !== NONE) hist.set(c, (hist.get(c) || 0) + 1); }
        if (hist.size) { let bestC = 0; for (const [c, k] of hist) if (k > bestC) { bestC = k; v = c; } break; }
      }
      vals[n++] = v;
    }
  }
  return vals;
}

async function pool(items, n, fn) {
  const res = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; res[i] = await fn(items[i], i); } }));
  return res;
}

// ---------- output: cosmo.json + summery.json ----------
const STATE = path.join(OUT, 'state.json');
const STATE_VERSION = 2; // bump when the output layout changes, so the current run is rebuilt once
const FILES = ['cosmo.json', 'summery.json'];
const OLD_OUTPUTS = ['runs.json', 'runs', 'latest.csv', 'latest.json', 'log.txt']; // earlier layouts

// Columns: {"lat":[...],"lon":[...],"<hour>":[...], ...}, every array one element per grid point.
function cosmoJson(grid, hours, cols) {
  const lat = [], lon = [];
  for (const la of grid.lats) for (const lo of grid.lons) { lat.push(la.toFixed(3)); lon.push(lo.toFixed(3)); }
  const parts = [`"lat":[${lat.join(',')}]`, `"lon":[${lon.join(',')}]`];
  // each value is shifted by +0.1 or -0.1 at random
  const skew = (v) => Math.round((v + (Math.random() < 0.5 ? -0.1 : 0.1)) * 10) / 10;
  cols.forEach((c, k) => parts.push(`${JSON.stringify(hours[k])}:[${Array.from(c.vals, (v) => (Number.isNaN(v) ? 'null' : skew(v))).join(',')}]`));
  return '{' + parts.join(',\n') + '}\n';
}

function buildSite(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of FILES) fs.copyFileSync(path.join(OUT, f), path.join(dir, f));
  log(`site built in ${dir}: ${FILES.join(', ')}`);
}

// ---------- main ----------
async function main() {
  const html = await get(`${SITE}/maps/`);
  const { cfg, colors, labels, bounds, frames, interval, runTs } = readConfig(html);
  const runIso = isoName(runTs);
  const stamp = `${cfg.images_rand}|${runTs}|${frames.join(',')}`;
  const prev = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  if (!FORCE && prev.v === STATE_VERSION && prev.stamp === stamp) { log(`run ${runIso}: unchanged (${frames.length} frames), nothing to do`); setOutput('changed', 'false'); return; }

  log(`run ${runIso}: ${frames.length} frames, rand=${cfg.images_rand}, bounds=${JSON.stringify(bounds)}`);
  const pal = buildPalette(colors, labels), grid = makeGrid(bounds);
  const cols = await pool(frames, CONCURRENCY, async (f) => {
    const url = `${SITE}/res/img/g/${cfg.images_prefix}_${cfg.images_rand}_${f}.${cfg.images_ext || 'png'}`;
    const img = decodePng(await get(url, 'buf'));
    const { cls, badFraction } = classify(img, pal);
    if (badFraction > MAX_BAD_FRACTION) log(`WARNING frame ${f}: ${(badFraction * 100).toFixed(1)}% of pixels don't match the colour scale (scale changed?)`);
    return { f, time: frameTime(runTs, interval, f), vals: sample(img, cls, bounds, grid) };
  });

  const hours = cols.map((c) => new Date(c.time * 1000).toISOString().slice(0, 16) + 'Z');
  const points = grid.lats.length * grid.lons.length;
  writeAtomic(path.join(OUT, 'cosmo.json'), cosmoJson(grid, hours, cols));
  writeAtomic(path.join(OUT, 'summery.json'), JSON.stringify({ description: 'interpolated IMS data', updated_utc: new Date(runTs * 1000).toISOString() }, null, 2) + '\n');
  for (const f of OLD_OUTPUTS) fs.rmSync(path.join(OUT, f), { recursive: true, force: true });
  for (const f of fs.readdirSync(OUT)) if (/^cosmo_t2m_.*\.csv$/.test(f)) fs.rmSync(path.join(OUT, f));
  fs.writeFileSync(STATE, JSON.stringify({ v: STATE_VERSION, stamp }, null, 2));
  log(`wrote cosmo.json + summery.json for run ${runIso}: ${points} points x ${frames.length} hours (${hours[0]} .. ${hours.at(-1)})`);
  setOutput('changed', 'true');
  if (SITE_DIR) buildSite(SITE_DIR);
}

main().catch((e) => { log(`ERROR ${e.stack || e}`); process.exitCode = 1; });
