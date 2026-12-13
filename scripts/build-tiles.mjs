#!/usr/bin/env node
// Build de las teselas propias del mapa de madmovil (ANDROID_PETICIONES.md #1).
//
// Genera, en una carpeta lista para subir a R2:
//   madrid-<YYYYMMDD>.pmtiles  — extracto del mapa base de Protomaps (build diario, SOLO la
//                                bbox de la Comunidad de Madrid) vía `pmtiles extract` remoto:
//                                solo se descargan los bytes de la bbox, no el planeta entero
//   styles/light.json|dark.json — estilos MapLibre generados con @protomaps/basemaps
//                                (labels en español), apuntando a tiles.madmovil.es con
//                                esquema pmtiles://, glifos y sprites PROPIOS
//   fonts/<fontstack>/<range>.pbf — glifos usados por los estilos, copiados de
//                                protomaps/basemaps-assets (licencia OFL, va el OFL.txt)
//   sprites/v4/{light,dark}[_@2x].{json,png} — sprites de los estilos (derivado tangrams, MIT)
//   MANIFEST.json              — tamaño, URLs finales y cabeceras de lo generado
//
// Uso:
//   node scripts/build-tiles.mjs                     # todo (probe del build → extract → estilos → assets)
//   node scripts/build-tiles.mjs --upload            # además sube todo al bucket R2 madmovil-tiles
//                                                     #   (CLOUDFLARE_API_TOKEN en env, permiso R2 Storage:Edit)
//   node scripts/build-tiles.mjs --skip-extract      # reusa el .pmtiles que ya haya en --out
//   node scripts/build-tiles.mjs --skip-assets       # solo estilos (reusa fonts/sprites ya copiados)
//   node scripts/build-tiles.mjs --date=20261213 --maxzoom=15 --out=tiles-dist
//
// El binario `pmtiles` se busca en PATH (o PMTILES_BIN); si no está se descarga el último
// release de github.com/protomaps/go-pmtiles a scripts/.tools/ (gitignored).
// Regenerar cada 3-6 meses basta: actualizar el mapa = reejecutar + subir el archivo nuevo
// (el nombre lleva la fecha, los estilos apuntan al nuevo y los clientes lo recogen).
//
// Requiere (devDependency): @protomaps/basemaps  →  npm install

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { layers, namedFlavor } from '@protomaps/basemaps';
import { readZip, zipEntryBuffer } from './crtm-ingest.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOLS_DIR = join(ROOT, 'scripts', '.tools');

// Contrato con la app (ANDROID_PETICIONES.md #1): dominio y rutas servidas por el bucket
const TILES_BASE = 'https://tiles.madmovil.es';
const R2_BUCKET = 'madmovil-tiles';
// bbox orientativa de la Comunidad de Madrid con margen (W,S,E,N)
const DEFAULT_BBOX = '-4.60,39.85,-3.03,41.20';
const DEFAULT_MAXZOOM = 15;
const BUILD_BASE = 'https://build.protomaps.com';
const ASSETS_ZIP = 'https://github.com/protomaps/basemaps-assets/archive/refs/heads/main.zip';
const ATTRIBUTION =
  '<a href="https://openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a> · <a href="https://protomaps.com" target="_blank" rel="noopener">© Protomaps</a>';

const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
const CACHE_STYLES = 'public, max-age=3600';

const CONTENT_TYPES = {
  '.pmtiles': 'application/octet-stream',
  '.json': 'application/json',
  '.png': 'image/png',
  '.pbf': 'application/x-protobuf',
  '.txt': 'text/plain; charset=utf-8',
};

// Límite del endpoint REST de R2 (single PUT): ficheros mayores exigen S3/rclone
const R2_REST_MAX_BYTES = 300 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    date: null,
    maxzoom: DEFAULT_MAXZOOM,
    bbox: DEFAULT_BBOX,
    out: 'tiles-dist',
    upload: false,
    skipExtract: false,
    skipAssets: false,
  };
  for (const arg of argv) {
    const m = /^--(date|maxzoom|bbox|out)=(.+)$/.exec(arg);
    if (m) opts[m[1]] = m[2];
    else if (arg === '--upload') opts.upload = true;
    else if (arg === '--skip-extract') opts.skipExtract = true;
    else if (arg === '--skip-assets') opts.skipAssets = true;
    else {
      console.error(`Argumento desconocido: ${arg} (ver cabecera del script)`);
      process.exit(2);
    }
  }
  opts.maxzoom = Number.parseInt(opts.maxzoom, 10);
  if (!Number.isInteger(opts.maxzoom) || opts.maxzoom < 0 || opts.maxzoom > 15) {
    console.error(`--maxzoom debe ser un entero 0-15 (el feed Protomaps llega a 15)`);
    process.exit(2);
  }
  const bboxParts = opts.bbox.split(',').map(Number);
  if (bboxParts.length !== 4 || bboxParts.some((n) => !Number.isFinite(n))) {
    console.error(`--bbox debe ser W,S,E,N (números separados por coma)`);
    process.exit(2);
  }
  return opts;
}

function ymd(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/** ¿Existe el build diario de Protomaps? HEAD con fallback a GET con Range (por si el origen rechaza HEAD) */
async function probeUrl(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
    if (res.status === 200 || res.status === 206) return true;
  } catch {
    /* probamos con GET */
  }
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-15' },
      signal: AbortSignal.timeout(20000),
    });
    await res.body?.cancel().catch(() => {});
    return res.status === 200 || res.status === 206;
  } catch {
    return false;
  }
}

async function resolveBuildUrl(opts) {
  if (opts.date) {
    if (!/^\d{8}$/.test(opts.date)) {
      console.error('--date debe ser YYYYMMDD');
      process.exit(2);
    }
    return { url: `${BUILD_BASE}/${opts.date}.pmtiles`, date: opts.date };
  }
  // builds diarios: hoy y hasta 4 días atrás (el del día puede no estar publicado aún)
  for (let back = 0; back <= 4; back++) {
    const date = ymd(new Date(Date.now() - back * 86_400_000));
    const url = `${BUILD_BASE}/${date}.pmtiles`;
    if (await probeUrl(url)) return { url, date };
  }
  console.error('No se encontró ningún build diario de Protomaps en los últimos 5 días');
  process.exit(1);
}

// ---------- pmtiles CLI ----------

function runCmd(bin, args) {
  const res = spawnSync(bin, args, { stdio: 'pipe', encoding: 'utf8' });
  return { ok: res.status === 0, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

async function downloadBuffer(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'madmovil-build-tiles/1.0' }, // la API de GitHub lo exige
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`descarga ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Extrae el binario pmtiles de un zip (Windows) o tar.gz (Linux/Darwin) y lo deja en scripts/.tools */
function extractToolArchive(buf, name) {
  mkdirSync(TOOLS_DIR, { recursive: true });
  const binName = process.platform === 'win32' ? 'pmtiles.exe' : 'pmtiles';
  const dest = join(TOOLS_DIR, binName);
  if (name.endsWith('.zip')) {
    const entries = readZip(buf);
    const entry = [...entries.values()].find((e) => /(^|\/)pmtiles(\.exe)?$/.test(e.name));
    if (!entry) throw new Error('el zip de pmtiles no contiene el binario');
    writeFileSync(dest, zipEntryBuffer(buf, entry));
    return dest;
  }
  if (name.endsWith('.tar.gz') || name.endsWith('.tgz')) {
    // tar POSIX de 512 bytes por cabecera: name(0) size(124, octal) typeflag(156)
    const tar = gunzipSync(buf);
    let offset = 0;
    while (offset + 512 <= tar.length) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every((b) => b === 0)) break;
      const fileName = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
      const size =
        Number.parseInt(header.toString('ascii', 124, 136).replace(/[^0-9]/g, ''), 8) || 0;
      const type = String.fromCharCode(header[156]);
      const dataStart = offset + 512;
      if (type === '0' && /(^|\/)pmtiles$/.test(fileName)) {
        writeFileSync(dest, tar.subarray(dataStart, dataStart + size));
        return dest;
      }
      offset = dataStart + Math.ceil(size / 512) * 512;
    }
    throw new Error('el tar.gz de pmtiles no contiene el binario');
  }
  throw new Error(`archivo de release no soportado: ${name}`);
}

async function ensurePmtilesCli() {
  const fromEnv = process.env.PMTILES_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const candidates = [process.platform === 'win32' ? 'pmtiles.exe' : 'pmtiles'];
  for (const candidate of candidates) {
    const probe = runCmd(candidate, ['version']);
    if (probe.ok) return candidate;
  }

  const localBin = join(TOOLS_DIR, process.platform === 'win32' ? 'pmtiles.exe' : 'pmtiles');
  if (!existsSync(localBin)) {
    console.log('pmtiles CLI no encontrado: descargando el último release de go-pmtiles…');
    const release = await downloadBuffer(
      'https://api.github.com/repos/protomaps/go-pmtiles/releases/latest',
    );
    const json = JSON.parse(release.toString('utf8'));
    const wanted =
      process.platform === 'win32'
        ? /Windows_x86_64\.zip$/
        : process.platform === 'darwin' && process.arch === 'arm64'
          ? /Darwin_arm64\.tar\.gz$/
          : process.platform === 'darwin'
            ? /Darwin_x86_64\.tar\.gz$/
            : /Linux_x86_64\.tar\.gz$/;
    const asset = (json.assets ?? []).find((a) => wanted.test(a.name));
    if (!asset) {
      console.error(
        `No se encontró el asset para ${process.platform}/${process.arch} en el release`,
      );
      console.error(
        'Descárgalo a mano de https://github.com/protomaps/go-pmtiles/releases y usa PMTILES_BIN',
      );
      process.exit(1);
    }
    const archive = await downloadBuffer(asset.browser_download_url);
    extractToolArchive(archive, asset.name);
    if (process.platform !== 'win32') {
      const { chmodSync } = await import('node:fs');
      chmodSync(localBin, 0o755);
    }
  }
  const check = runCmd(localBin, ['version']);
  if (!check.ok) {
    console.error(`El binario descargado no ejecuta: ${check.stderr}`);
    process.exit(1);
  }
  return localBin;
}

function extractTiles(pmtilesBin, opts, buildUrl, date, outDir) {
  const dest = join(outDir, `madrid-${date}.pmtiles`);
  console.log(`\n== Extract ${buildUrl} → ${dest} (z0-${opts.maxzoom}, bbox ${opts.bbox}) ==`);
  console.log('(descarga por rangos: solo los bytes de la bbox; puede tardar varios minutos)');
  const baseArgs = ['extract', buildUrl, dest, `--bbox=${opts.bbox}`, `--maxzoom=${opts.maxzoom}`];
  // --download-threads acelera la fase de descarga; si la versión no lo soporta, reintento sin extras
  const attempts = [baseArgs.concat(['--download-threads=8', '--overfetch=0.05']), baseArgs];
  for (const [i, args] of attempts.entries()) {
    const res = spawnSync(pmtilesBin, args, { stdio: 'inherit' });
    if (res.status === 0) return dest;
    if (i === attempts.length - 1) {
      console.error(`pmtiles extract falló (exit ${res.status})`);
      process.exit(1);
    }
    console.log('reintento sin flags opcionales (¿versión de pmtiles antigua?)…');
  }
  throw new Error('unreachable');
}

// ---------- estilos ----------

function styleJson(flavor, pmtilesUrl, spriteVersion) {
  return {
    version: 8,
    glyphs: `${TILES_BASE}/fonts/{fontstack}/{range}.pbf`,
    sprite: `${TILES_BASE}/sprites/${spriteVersion}/${flavor}`,
    sources: {
      protomaps: {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        attribution: ATTRIBUTION,
      },
    },
    layers: layers('protomaps', namedFlavor(flavor), { lang: 'es' }),
  };
}

/** candidatos a fontstack de un estilo: text-font puede ser cadena de fontstacks o una
 *  expresión MapLibre (["case",...,["literal",["Noto Sans Medium"]],...]) — se recogen las
 *  hojas string; downloadAssets los valida contra los directorios que realmente hay en los
 *  assets (los operadores de expresión quedan fuera por la intersección) */
function fontStacksOf(style) {
  const candidates = new Set();
  const collect = (value) => {
    if (Array.isArray(value)) {
      for (const v of value) collect(v);
    } else if (typeof value === 'string') {
      candidates.add(value);
    }
  };
  for (const layer of style.layers) {
    const fonts = layer.layout?.['text-font'];
    if (fonts) collect(fonts);
  }
  return candidates;
}

/** icon-image estáticos de un estilo (las expresiones se ignoran: no se pueden resolver) */
function staticIconsOf(style) {
  const icons = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (k === 'icon-image' && typeof v === 'string') icons.add(v);
        else walk(v);
      }
    }
  };
  walk(style.layers);
  return icons;
}

// ---------- assets (fonts + sprites de protomaps/basemaps-assets) ----------

async function downloadAssets(outDir, styles) {
  console.log(`\n== Assets: ${ASSETS_ZIP} ==`);
  const zipBuf = await downloadBuffer(ASSETS_ZIP);
  // los archivos de GitHub van dentro de un directorio raíz (basemaps-assets-main/): se pela
  const entries = new Map();
  for (const [name, entry] of readZip(zipBuf)) {
    const rel = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;
    if (rel) entries.set(rel, entry);
  }
  const names = [...entries.keys()];

  // sprites: v4 si existe, si no v3 (el estilo apunta a la versión que copiemos; los nombres
  // pueden quedar en raíz tras pelar el directorio del archivo de GitHub o bajo otra carpeta)
  const spriteVersion = ['v4', 'v3'].find((v) =>
    names.some((n) => n === `sprites/${v}/light.json` || n.endsWith(`/sprites/${v}/light.json`)),
  );
  if (!spriteVersion) {
    console.error('El zip de assets no trae sprites v4 ni v3 (¿estructura cambiada?)');
    process.exit(1);
  }
  for (const flavor of ['light', 'dark']) {
    for (const suffix of ['.json', '.png', '@2x.json', '@2x.png']) {
      const name = `sprites/${spriteVersion}/${flavor}${suffix}`;
      const entry = entries.get(name);
      if (!entry) {
        console.error(`Falta ${name} en el zip de assets`);
        process.exit(1);
      }
      writeFileFromEntry(outDir, zipBuf, entry, name);
    }
  }

  // glifos: SOLO los fontstacks que usan los estilos y que existen en los assets
  // (la intersección descarta los operadores de las expresiones text-font)
  const available = new Set();
  for (const name of names) {
    const m = /^fonts\/([^/]+)\/[^/]+\.pbf$/.exec(name);
    if (m) available.add(m[1]);
  }
  const candidates = new Set([...fontStacksOf(styles.light), ...fontStacksOf(styles.dark)]);
  const needed = new Set([...candidates].filter((s) => available.has(s)));
  if (needed.size === 0) {
    console.error(
      'Ningún candidato de text-font existe en los assets del zip (¿estructura o estilos cambiados?)',
    );
    process.exit(1);
  }
  const unknown = [...candidates].filter((s) => !available.has(s));
  if (unknown.length > 0) {
    console.warn(
      `AVISO: candidatos de text-font sin directorio en los assets: ${unknown.join(', ')}`,
    );
  }
  let fontFiles = 0;
  for (const name of names) {
    const m = /^fonts\/([^/]+)\/[^/]+\.pbf$/.exec(name);
    if (m && needed.has(m[1])) {
      writeFileFromEntry(outDir, zipBuf, entries.get(name), name);
      fontFiles++;
    }
  }
  // licencia OFL de las fuentes
  const ofl = entries.get('fonts/OFL.txt');
  if (ofl) writeFileFromEntry(outDir, zipBuf, ofl, 'fonts/OFL.txt');

  console.log(
    `sprites ${spriteVersion} (light+dark, 1x/2x) y ${fontFiles} glifos de ${needed.size} fontstack(s): ${[...needed].join(', ')}`,
  );
  return { spriteVersion, fontStacks: [...needed] };
}

function writeFileFromEntry(outDir, zipBuf, entry, relPath) {
  const dest = join(outDir, relPath);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, zipEntryBuffer(zipBuf, entry));
}

function validateSprites(outDir, styles, spriteVersion) {
  // sanity: los icon-image estáticos del estilo existen en el sprite elegido
  for (const flavor of ['light', 'dark']) {
    const sprite = JSON.parse(
      readFileSync(join(outDir, 'sprites', spriteVersion, `${flavor}.json`), 'utf8'),
    );
    const have = new Set(Object.keys(sprite));
    const missing = [...staticIconsOf(styles[flavor])].filter((icon) => !have.has(icon));
    if (missing.length > 0) {
      console.error(
        `El estilo ${flavor} usa iconos que no están en sprites/${spriteVersion}: ${missing.join(', ')}\n` +
          '(versión de @protomaps/basemaps desalineada con basemaps-assets — revisa la combinación)',
      );
      process.exit(1);
    }
  }
}

// ---------- subida a R2 (REST, mismo patrón que crtm-ingest; Cache-Control como wrangler) ----------

function accountFromWranglerToml() {
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  const toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  const id = /^account_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  if (!id) throw new Error('account_id no encontrado en wrangler.toml (ni CLOUDFLARE_ACCOUNT_ID)');
  return id;
}

async function withRetries(op, _label, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await op();
    } catch (err) {
      lastError = err;
      const status = err?.status;
      const retryable = status === undefined || status === 429 || status >= 500;
      if (!retryable || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
  throw lastError;
}

async function r2PutObject(
  token,
  accountId,
  key,
  filePath,
  { contentType, cacheControl, timeoutMs = 120000 },
) {
  const path = key.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${R2_BUCKET}/objects/${path}`;
  const body = readFileSync(filePath);
  await withRetries(async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error(`R2 PUT ${key}: HTTP ${res.status} ${text.slice(0, 200)}`), {
        status: res.status,
      });
    }
    const json = JSON.parse(text);
    if (!json.success) throw new Error(`R2 PUT ${key} rechazado: ${text.slice(0, 300)}`);
  }, `R2 PUT ${key}`);
  return body.length;
}

function listOutputFiles(outDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else files.push({ path: p, rel: p.slice(outDir.length + 1).replaceAll('\\', '/') });
    }
  };
  walk(outDir);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function cacheControlFor(rel, pmtilesName) {
  if (rel.startsWith('styles/')) return CACHE_STYLES;
  if (rel === pmtilesName || rel.startsWith('fonts/') || rel.startsWith('sprites/')) {
    return CACHE_IMMUTABLE;
  }
  return null; // MANIFEST.json y demás: sin cabeceras
}

async function uploadAll(outDir, pmtilesName) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    console.error(
      '--upload requiere CLOUDFLARE_API_TOKEN en el entorno (permiso Workers R2 Storage: Edit)',
    );
    process.exit(1);
  }
  const accountId = accountFromWranglerToml();
  const files = listOutputFiles(outDir).filter((f) => f.rel !== 'MANIFEST.json');
  const big = files.filter((f) => statSync(f.path).size > R2_REST_MAX_BYTES);
  if (big.length > 0) {
    for (const f of big) {
      console.error(
        `R2 REST solo acepta PUTs ≤ 300 MB y ${f.rel} pesa ${(statSync(f.path).size / 1048576).toFixed(1)} MB\n` +
          `  Súbelo con rclone (S3) o baja --maxzoom y regenera. rclone:\n` +
          `    rclone copy "${f.path}" r2:${R2_BUCKET} --header-upload "Cache-Control: ${CACHE_IMMUTABLE}"\n` +
          '  (sección "S3 API" de la doc de R2 para las credenciales)',
      );
    }
    process.exit(1);
  }
  console.log(`\n== Subida a R2 (${R2_BUCKET}): ${files.length} objetos ==`);
  let uploaded = 0;
  let bytes = 0;
  const CONCURRENCY = 8;
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    const batch = files.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (f) => {
        const ext = f.rel.slice(f.rel.lastIndexOf('.'));
        const cc = cacheControlFor(f.rel, pmtilesName);
        if (cc === null) return; // solo estilos/pmtiles/fonts/sprites
        const size = statSync(f.path).size;
        const timeoutMs = size > 50 * 1048576 ? 15 * 60000 : 120000;
        await r2PutObject(token, accountId, f.rel, f.path, {
          contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
          cacheControl: cc,
          timeoutMs,
        });
        uploaded++;
        bytes += size;
        if (uploaded % 50 === 0 || uploaded === files.length) {
          console.log(`  ${uploaded}/${files.length} objetos (${(bytes / 1048576).toFixed(1)} MB)`);
        }
      }),
    );
  }
  console.log(`Subidos ${uploaded} objetos (${(bytes / 1048576).toFixed(1)} MB)`);
  return { uploaded, bytes };
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = resolve(opts.out);
  mkdirSync(outDir, { recursive: true });

  const build = await resolveBuildUrl(opts);
  console.log(`Build de Protomaps: ${build.url}`);

  const pmtilesBin = await ensurePmtilesCli();
  console.log(`pmtiles CLI: ${pmtilesBin} (${runCmd(pmtilesBin, ['version']).stdout.trim()})`);

  const pmtilesName = `madrid-${build.date}.pmtiles`;
  const pmtilesPath = join(outDir, pmtilesName);
  if (opts.skipExtract && existsSync(pmtilesPath)) {
    console.log(`--skip-extract: reusando ${pmtilesPath}`);
  } else if (existsSync(pmtilesPath)) {
    console.log(`${pmtilesName} ya existe en ${opts.out} — se reutiliza (borra para regenerar)`);
  } else {
    extractTiles(pmtilesBin, opts, build.url, build.date, outDir);
  }
  if (!existsSync(pmtilesPath)) {
    console.error(`Falta ${pmtilesPath}`);
    process.exit(1);
  }
  const pmtilesBytes = statSync(pmtilesPath).size;
  console.log(
    `PMTiles: ${(pmtilesBytes / 1048576).toFixed(2)} MB (${pmtilesBytes.toLocaleString('es')} bytes)`,
  );

  // estilos (primero con sprite v4 supuesto; se regeneran si los assets traen v3)
  const pmtilesUrl = `${TILES_BASE}/${pmtilesName}`;
  let styles = {
    light: styleJson('light', pmtilesUrl, 'v4'),
    dark: styleJson('dark', pmtilesUrl, 'v4'),
  };
  let spriteVersion = 'v4';
  if (!opts.skipAssets) {
    const assets = await downloadAssets(outDir, styles);
    if (assets.spriteVersion !== spriteVersion) {
      spriteVersion = assets.spriteVersion;
      styles = {
        light: styleJson('light', pmtilesUrl, spriteVersion),
        dark: styleJson('dark', pmtilesUrl, spriteVersion),
      };
    }
  }
  mkdirSync(join(outDir, 'styles'), { recursive: true });
  writeFileSync(join(outDir, 'styles', 'light.json'), JSON.stringify(styles.light));
  writeFileSync(join(outDir, 'styles', 'dark.json'), JSON.stringify(styles.dark));
  console.log(
    `\nEstilos: styles/light.json y styles/dark.json (labels es, pmtiles://${pmtilesUrl})`,
  );

  if (!opts.skipAssets) validateSprites(outDir, styles, spriteVersion);

  // cabecera del extracto para el manifiesto (zooms/bounds reales)
  const headerJson = runCmd(pmtilesBin, ['show', pmtilesPath, '--header-json']);
  const header = headerJson.ok ? JSON.parse(headerJson.stdout) : null;

  const manifest = {
    generatedAt: new Date().toISOString(),
    sourceBuild: build.url,
    pmtiles: pmtilesName,
    pmtilesBytes,
    bbox: opts.bbox,
    maxzoom: opts.maxzoom,
    spriteVersion,
    header,
    styles: {
      light: `${TILES_BASE}/styles/light.json`,
      dark: `${TILES_BASE}/styles/dark.json`,
    },
    attribution: ATTRIBUTION,
  };
  writeFileSync(join(outDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));

  console.log(`\n== Resumen (${opts.out}/) ==`);
  console.log(`  ${pmtilesName}  ${(pmtilesBytes / 1048576).toFixed(2)} MB  [${CACHE_IMMUTABLE}]`);
  for (const f of listOutputFiles(outDir)) {
    if (f.rel === pmtilesName || f.rel === 'MANIFEST.json') continue;
    console.log(`  ${f.rel}  ${(statSync(f.path).size / 1024).toFixed(1)} KB`);
  }
  console.log(`\nURLs para la app:`);
  console.log(`  estilo claro:  ${manifest.styles.light}`);
  console.log(`  estilo oscuro: ${manifest.styles.dark}`);

  if (opts.upload) {
    await uploadAll(outDir, pmtilesName);
    console.log('\nVerificación sugerida:');
    console.log(`  curl -sI ${TILES_BASE}/${pmtilesName}`);
    console.log(
      `  curl -s -o NUL -w "%{http_code}\\n" -r 0-126 ${TILES_BASE}/${pmtilesName}   # 206`,
    );
    console.log(`  curl -s ${TILES_BASE}/styles/light.json | head -c 300`);
  } else {
    console.log('\nSubida manual (el endpoint REST de R2 acepta ≤300 MB por PUT):');
    console.log(`  ...o reejecuta con --upload (CLOUDFLARE_API_TOKEN con permiso R2 Storage:Edit)`);
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err?.message ?? err}`);
  process.exit(1);
});
