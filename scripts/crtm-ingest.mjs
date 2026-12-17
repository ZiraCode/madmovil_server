#!/usr/bin/env node
import zlib from 'node:zlib';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FEEDS = [
  {
    // Interurbanos desde el NAP (dataset 1160, GTFS-ZIP del MITRAMS) desde 2026-12-14: el
    // canal ArcGIS publicó la v20261205 con 19 rutas declaradas SIN trips (223/224/224A/226/
    // 227/229, familia 72x...) y la purga del pipeline borró líneas reales de producción
    // (ver applyRetention); el NAP sirve la v20261117 completa. Mismo flujo que cercanías.
    // El itemId de ArcGIS se conserva documentado: 885399f83408473c8d815e40c5e702b7
    network: 'interurban',
    source: 'nap',
    datasetId: 1160,
    zipName: 'interurban.zip',
    altZipNames: ['interurbanos.zip'],
    posteService: 'M8_Red/FeatureServer/1',
    postePage: 16000,
  },
  {
    network: 'urban',
    itemId: '357e63c2904f43aeb5d8a267a64346d8',
    zipName: 'urban.zip',
    altZipNames: ['urbanos.zip'],
    posteService: 'M9_Red/FeatureServer/1',
    postePage: 10000,
  },
  {
    // Metro Ligero (M10): sin capa Postes → municipio por parada de bus más cercana.
    // stop_code NO es único entre redes → código público derivado del stop_id (par_10_5 → 10_5)
    network: 'ml',
    itemId: 'aaed26cc0ff64b0c947ac0bc3e033196',
    zipName: 'ml.zip',
    altZipNames: ['google_transit_M10.zip', 'M10.zip'],
    namespaceStopIds: true,
    muniStrategy: 'nn',
  },
  {
    // Metro (M4): mismo patrón que ml (códigos 4_<n>, municipio NN). Usa frequencies.txt:
    // trips plantilla + bandas (se expanden en query time, no se materializan).
    // Fuente NAP dataset 933 desde 2026-12-17: el CRTM retiró el item de ArcGIS (HTTP 403
    // GWM_0003 en metadata y /data, detectado por el cron del 17-12) y el NAP sirve el MISMO
    // zip (fichero 1134, 1.503.773 B idénticos, verificado 2026-12-14; histórico sin
    // publicaciones desde 2025-05-30). El itemId retirado se conserva documentado:
    // 5c7f2951962540d69ffe8f640d94c246.
    // El feed sigue stale (calendario caducado 2026-05-27): el gate de frescura lo toma en
    // modo catálogo (líneas/paradas/geometría SIN horarios) hasta que el CRTM lo repubblique
    // — entonces el detector por fechaActualizacion reescribe los docs completos solo.
    network: 'metro',
    source: 'nap',
    datasetId: 933,
    zipName: 'metro.zip',
    altZipNames: ['google_transit_M4.zip', 'M4.zip'],
    namespaceStopIds: true,
    muniStrategy: 'nn',
  },
  {
    // Cercanías Renfe Madrid (núcleo 10T) desde el NAP (Punto de Acceso Nacional de datos
    // del transporte). El zip trae TODA España (848 rutas): normalizeCercaniasFiles filtra
    // las rutas 10T*, agrupa por route_short_name (cada dirección es un route_id propio en
    // este feed) y sintetiza routeIds 10T_<label> con direction_id derivado de terminales.
    // stop_id es numérico de 5 dígitos y colisionaría con los stop_code de bus → prefijo r_.
    // Feed de ventana móvil: calendario ~30 días republicado a diario (~04:00 UTC, antes
    // del cron de las 05:30) → margen de frescura propio (15 d), no el estándar de 30.
    network: 'cercanias',
    source: 'nap',
    datasetId: 929,
    routeIdPrefix: '10T',
    stopCodePrefix: 'r_',
    zipName: 'cercanias.zip',
    altZipNames: ['RENFE_CERCA.zip'],
    muniStrategy: 'nn',
    freshnessMarginDays: 15,
    destFromTripTerminal: true,
    directionStops: 'longest',
    // Guardar trip_id original (tid) en los docs: el GTFS-RT de Renfe (gtfsrt.renfe.com,
    // CC BY 4.0) identifica los trips con el MISMO trip_id ('10'+día+letra de día de la
    // ventana móvil + trenId + línea, p. ej. 1041L19789C5, y SPECIAL_10_* los refuerzos)
    // → join exacto con el tiempo real en /crtm/arrivals sin heurísticas
    rtTripIds: true,
  },
];

const ARCGIS_ITEM = (itemId) =>
  `https://www.arcgis.com/sharing/rest/content/items/${itemId}?f=json`;
const ARCGIS_DATA = (itemId) => `https://www.arcgis.com/sharing/rest/content/items/${itemId}/data`;
const POSTE_QUERY = (service) =>
  `https://services5.arcgis.com/UxADft6QPcvFyDU1/arcgis/rest/services/${service}/query`;
const MUNICIPIOS_URL =
  'https://datos.comunidad.madrid/dataset/0781c37e-bc64-4143-8029-18865bedbc3d/resource/17feaf92-8749-44e4-a81c-6abee0df52e4/download/municipio_comunidad_madrid.json';

const KV_KEYS = {
  STOPS_ALL: 'crtm:stops:all',
  LINES_ALL: 'crtm:lines:all',
  LINE_PREFIX: 'crtm:line:',
  META: 'crtm:meta',
  METRO_TI_MAP: 'crtm:metro:ti-map',
  ACCESSIBILITY: 'crtm:accessibility',
};

// stops:all de la familia EMT (lo escribe el worker desde la API de la EMT,
// EMT_CONFIG.CACHE_KEYS.STOPS_ALL): el pipeline solo lo LEE para el join de accesibilidad
const EMT_STOPS_ALL_KEY = 'stops:all';

// Mapa de teleindicadores de Metro (arrivals 4_*): capa M4_Estaciones del ArcGIS del CRTM
// → 4_<n>→idnumérica de serviciosapp.metromadrid.es. IDESTACION = nuestro código público,
// CODIGOCTMESTACIONREDMETRO agrupa la estación física y el CODIGOEMPRESA de la fila
// primaria (CODIGOESTACION == CODIGOCTM) es el id del API (verificado 2026-12-14: Sol
// 0112→112 responde L1+L2+L3; los de filas no primarias —0208/0306— responden vacío)
const METRO_TI = {
  SERVICE: 'M4_Red/FeatureServer/0',
  PAGE: 5000,
  MAX_PAGES: 20,
  MIN_ENTRIES: 200,
};

// Grado de accesibilidad por parada/estación (ANDROID_PETICIONES.md §6): campo
// GRADOACCESIBILIDAD (T/P/N = total/parcial/no accesible) de las capas *_Estaciones del
// mismo ArcGIS del CRTM (M4 metro, M5 cercanías, M6 EMT, M8/M9 bus interurbano/urbano,
// M10 ML). Joins: metro/ML por IDESTACION = nuestro código; bus por CODIGOESTACION =
// nuestro stop_code (sin padding, verificado con '740'); cercanías por NOMBRE+distancia
// (la capa usa códigos propios 5_*, no el stop_id Renfe); EMT por NOMBRE+distancia (la
// capa usa numeración propia 6_2670 ≠ stopId EMT, sin campo puente). El dato es un
// snapshot por lotes (FECHAACTUAL, hoy uniforme) → el artefacto viaja con su fecha (asOf)
// y la UI puede decir "según el CRTM, mayo de 2026".
const ACCESS = {
  PAGE: 2000,
  MAX_PAGES: 12,
  // suelos por capa: una capa vacía/truncada NO debe publicarse (borraría el grado de
  // toda una red); si una capa falla o queda bajo su suelo, se conserva el artefacto previo
  MIN: { m4: 200, m5: 90, m6: 4000, m8: 6000, m9: 2500, m10: 30 },
  // radio del join por nombre: estaciones (M5) generoso (coords GTFS vs capa pueden
  // diferir por accesos); postes de bus (M6) estrecho, el homónimo lejano debe quedar fuera
  CERCANIAS_MAX_DIST_M: 2000,
  EMT_MAX_DIST_M: 150,
  // tier posicional del join EMT: la capa M6 es un espejo de la red EMT (distancias
  // poste-a-poste medidas de 1-30 m) pero la EMT renombró ~1.100 paradas con nombre
  // propio ("Canalejas", "Benavente") y M6 conserva el cruce de calles ("CRUZ-PZA.
  // CANALEJAS") — sin este tier ese 22% quedaría en null por nombre imposible
  EMT_POSITIONAL_MAX_DIST_M: 30,
  // tokens fuera del join por nombre: conectores + TIPOS DE VÍA Y LUGAR (la identidad está
  // en el nombre de la calle, no en el tipo; la capa M6 los abrevia — AV., Cº, PZA — y la
  // EMT los escribe completos) + títulos abreviados por la capa (FCO, STA, DR, GRAL) +
  // todo token de 1 letra (residuos de Nº, Pº, Mª…). Medido: sin esto el join EMT casa
  // solo el 28% de la red. Mismo espíritu que STOP_NAME_CONNECTORS de crtm-incidents.ts
  // en el worker (listas separadas por diseño)
  DROP: new Set([
    'de',
    'del',
    'la',
    'el',
    'los',
    'las',
    'y',
    'a',
    'en',
    'e',
    'o',
    'avenida',
    'av',
    'avda',
    'avd',
    'paseo',
    'pso',
    'psa',
    'camino',
    'cno',
    'calle',
    'plaza',
    'pza',
    'pl',
    'glorieta',
    'gta',
    'carretera',
    'ctra',
    'crta',
    'bulevar',
    'blvr',
    'blv',
    'boulevard',
    'autopista',
    'autovia',
    'via',
    'puente',
    'pte',
    'fuente',
    'fte',
    'estacion',
    'est',
    'centro',
    'ctro',
    'parque',
    'pque',
    'colegio',
    'col',
    'instituto',
    'inst',
    'puerto',
    'pto',
    'doctor',
    'dr',
    'francisco',
    'fco',
    'fcos',
    'general',
    'gral',
    'santa',
    'sta',
    'santo',
    'sto',
    'senora',
    'sra',
    'nuestra',
    'ntra',
    'ciudad',
    'cdad',
    'teniente',
    'tte',
    'capitan',
    'cte',
    'profesor',
    'prof',
    'hermanos',
    'hnos',
    'arquitecto',
    'arq',
    'ingeniero',
    'ing',
    'numero',
  ]),
};

// Alias del join de cercanías: nuestro r_* → IDESTACION de la capa M5. Las convenciones
// de nombre casan por tokens (Madrid-Atocha Cercanías ↔ MADRID ATOCHA CERCANÍAS), pero
// cuando un nombre no casa por construcción se fija aquí; los misses de cada run se
// reportan en counts.accessibility.cercaniasMisses. Sembrados con los 2 misses reales
// del dry-run del 2026-12-14 (la capa abrevia "C.COM." y "La Serna" es ambiguo contra la
// estación Fuenlabrada a <2 km del tier de contención)
const ACCESS_M5_ALIASES = {
  r_10010: '5_13', // El Barrial-Centro Comercial Pozuelo
  r_35010: '5_77', // La Serna-Fuenlabrada
};

const LIMITS = {
  MIN_STOPS: 7000,
  MIN_ROUTES: { interurban: 300, urban: 90, ml: 3, metro: 12, cercanias: 10 },
  MIN_TRIPS: 55000,
  MIN_STOP_TIME_ROWS: 1_400_000,
  MIN_MUNI_COVERAGE: 0.9,
  MAX_VALUE_BYTES: 24 * 1024 * 1024,
  MAX_POSTE_PAGES: 20,
  MAX_FREQ_DEPARTURES: 200_000, // techo de salidas expandibles de frequencies (real M4: ~21,6k)
};

// Gate de frescura: un feed cuyo calendario termina antes de hoy+FRESHNESS_MARGIN_DAYS
// entra en modo catálogo (líneas/paradas/geometría sin horarios) — nunca se sirven
// horarios caducados, pero el catálogo de red sigue visible
const FRESHNESS_MARGIN_DAYS = 30;

// Retención de líneas (applyRetention): una ruta declarada en routes.txt sin trips en el
// feed actual conserva su último doc conocido (marcado retained, salidas stale) durante
// como mucho estos días; después degrada a catálogo (noSchedule) para no servir horarios
// eternos de una línea de verdad suprimida
export const RETENTION_MAX_DAYS = 60;

// Municipio por vecino más cercano (feeds sin capa Postes): umbral máximo en metros
const NN_MUNI_MAX_M = 1000;

// Geometría de recorridos: los shapes van a R2 (no KV) porque son documentos
// potencialmente grandes y R2 no tiene cuota de escrituras tan ajustada.
export const SHAPES = {
  OBJECT_PREFIX: 'line/', // clave R2: line/<routeId>.json
  GAP_SPLIT_M: 500, // salto entre puntos consecutivos que corta la polilínea en otro tramo
  TOLERANCE_START_M: 1.5, // tolerancia inicial Douglas-Peucker (metros)
  TOLERANCE_MAX_M: 48, // tope si hay que degradar para caber en el presupuesto de tamaño
  MAX_JSON_BYTES: 150 * 1024, // objetivo máx por línea; si se pasa, se sube la tolerancia
  MAX_JSON_BYTES_HARD: 1024 * 1024, // límite duro: validación fallida
  PRECISION: 5, // decimales de coordenadas (~1 m)
};

// ---------- CSV ----------

export function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

export function* iterCsvRows(buf) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const cp1252 = new TextDecoder('windows-1252');
  let start = 0;
  let first = true;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    const end = nl === -1 ? buf.length : nl;
    let lineBuf = buf.subarray(start, end);
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    let text;
    try {
      text = utf8.decode(lineBuf);
    } catch {
      text = cp1252.decode(lineBuf);
    }
    if (first) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      first = false;
    }
    yield text;
    start = end + 1;
  }
}

export function parseGtfsTable(buf) {
  if (!buf) return [];
  const rows = iterCsvRows(buf);
  const header = parseCsvRow(rows.next().value).map((h) => h.trim());
  const out = [];
  for (const line of rows) {
    if (line === '') continue;
    const fields = parseCsvRow(line);
    const row = {};
    // trim de claves y valores: algunos feeds (Renfe/NAP) rellenan a ancho fijo con
    // espacios, incluso cabeceras ("end_date   ") y campos intermedios (trip_id)
    for (let i = 0; i < header.length; i++) row[header[i]] = (fields[i] ?? '').trim();
    out.push(row);
  }
  return out;
}

function parseCsvRow(line) {
  return parseCsvLine(line);
}

// ---------- Frescura de feeds (gate por calendario) ----------

function ymdToUtcMs(ymd) {
  return Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)));
}

export function ymdPlusDays(ymd, days) {
  return new Date(ymdToUtcMs(ymd) + days * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
}

export function madridTodayYmd(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(now)
    .replaceAll('-', '');
}

/**
 * Última fecha de servicio conocida del feed: max(end_date de calendar.txt, fechas de calendar_dates)
 * @returns {'YYYYMMDD' | null} null si el feed no declara calendario ni excepciones
 */
export function feedCalendarEnd(files) {
  let max = null;
  for (const row of parseGtfsTable(files['calendar.txt'])) {
    if (row.end_date && row.end_date > max) max = row.end_date;
  }
  for (const row of parseGtfsTable(files['calendar_dates.txt'])) {
    if (row.date && row.date > max) max = row.date;
  }
  return max;
}

/**
 * Feed caducado (o a punto de caducar): su horizonte de calendario queda a menos de
 * `marginDays` (default FRESHNESS_MARGIN_DAYS; los feeds de ventana móvil como cercanías
 * declaran uno propio más corto porque su calendario NUNCA supera hoy+30 por diseño).
 * Un feed así se publica en modo catálogo (líneas/paradas sin horarios) — la run NO aborta.
 */
export function feedIsStale(files, todayYmd, marginDays = FRESHNESS_MARGIN_DAYS) {
  const end = feedCalendarEnd(files);
  if (!end) return true;
  return end < ymdPlusDays(todayYmd, marginDays);
}

export function parseHms(value) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(value ?? '');
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  if (min > 59 || s > 59 || h > 47) return null;
  return h * 3600 + min * 60 + s;
}

/**
 * frequencies.txt GTFS (metro): bandas {from,to,headway} agrupadas por trip plantilla.
 * exact_times se ignora (la expansión en query time es la misma). Filas inválidas
 * (tiempos no parseables, to <= from, headway < 1) se descuentan y cuentan en `invalid`.
 */
export function parseFrequencies(buf) {
  const byTrip = new Map();
  let invalid = 0;
  for (const row of parseGtfsTable(buf)) {
    const from = parseHms(row.start_time);
    const to = parseHms(row.end_time);
    const headway = Number(row.headway_secs);
    if (from === null || to === null || to <= from || !Number.isFinite(headway) || headway < 1) {
      invalid++;
      continue;
    }
    let bands = byTrip.get(row.trip_id);
    if (!bands) {
      bands = [];
      byTrip.set(row.trip_id, bands);
    }
    bands.push({ from, to, headway });
  }
  return { byTrip, invalid };
}

/**
 * Bandas de frequencies de varios trips plantilla del MISMO patrón (dirección + días):
 * dedup exacto (operadores que publican la misma banda una vez por tipo de día bajo un
 * calendario "todos los días") y orden por `from`. No fusiona bandas adyacentes: la banda
 * ES la franja de headway homogéneo.
 */
export function mergeFreqBands(bands) {
  const seen = new Set();
  const out = [];
  for (const b of bands) {
    const key = `${b.from}|${b.to}|${b.headway}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ from: b.from, to: b.to, headway: b.headway });
  }
  out.sort((a, b) => a.from - b.from);
  return out;
}

export function normalizeZone(raw) {
  const z = (raw ?? '').trim();
  if (!z) return null;
  const m = /^zona\s+(.+)$/i.exec(z);
  return (m ? m[1] : z).trim().toUpperCase();
}

// route_color/route_text_color GTFS: RRGGBB sin # (se publica en mayúsculas; formato inválido → null)
export function normalizeColor(raw) {
  const c = (raw ?? '').trim().toUpperCase();
  return /^[0-9A-F]{6}$/.test(c) ? c : null;
}

// route_url: el GTFS CRTM publica la ficha del sitio antiguo (www.crtm.es/<routeId>.aspx,
// 404 desde la migración del portal a Umbraco 2026); la ficha actual es la misma ruta sin
// extensión. Solo se reescribe ese patrón exacto; cualquier otra URL pasa tal cual.
export function normalizeRouteUrl(raw) {
  const url = /^https?:\/\//i.test(raw ?? '') ? raw.trim() : null;
  if (!url) return null;
  return url.replace(/^(https?:\/\/(?:www\.)?crtm\.es\/[^/?#]+?)\.aspx(?=[?#]|$)/i, '$1');
}

// Código público de parada: los feeds de bus usan stop_code tal cual; M4/M10 namespacelan
// por red porque stop_code colisiona entre redes (par_10_5 → 10_5); cercanías usa stop_id
// con prefijo r_ (stop_id numérico de Renfe colisionaría con los stop_code de bus)
export function publicStopCode(feed, row) {
  if (feed.stopCodePrefix) return `${feed.stopCodePrefix}${(row.stop_id ?? '').trim()}`;
  if (!feed.namespaceStopIds) return row.stop_code;
  const id = row.stop_id ?? '';
  return id.startsWith('par_') ? id.slice(4) : id;
}

// Prefijos de tipo de día que trip_short_name puede llevar delante del label en bus
// (sondeo 2026-08-30: lv/Lv, ls, df, sdf, vsvf, vsdfvf, dyf). En ml/metro el short_name es
// el nombre del corredor completo, sin label → nunca produce dest. Un prefijo nuevo
// desconocido deja el trip sin dest y hace subir counts.dest.sinLabel (alarma de deriva).
export const TRIP_DEST_PREFIXES = new Set(['lv', 'ls', 'df', 'sdf', 'vsvf', 'vsdfvf', 'dyf']);

const TRIP_DEST_MAX_CHARS = 100;

// "[prefijo] <label> <destino> [(variante)]" → destino limpio del widget CRTM.
// Conservador: solo se limpia si el label aparece como token justo tras el prefijo opcional;
// el paréntesis de variante ("por Valdemoro", "Directo"...) se conserva, es lo canónico.
// Cualquier otro caso (sin label, label en otra posición, vacío tras limpiar) → null.
export function cleanTripDest(rawShortName, label) {
  const s = (rawShortName ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const tokens = s.split(' ');
  let i = 0;
  if (tokens.length > 1 && TRIP_DEST_PREFIXES.has(tokens[0].toLowerCase())) i = 1;
  if (i >= tokens.length || tokens[i].toUpperCase() !== String(label ?? '').toUpperCase())
    return null;
  const dest = tokens
    .slice(i + 1)
    .join(' ')
    .trim()
    .slice(0, TRIP_DEST_MAX_CHARS);
  return dest || null;
}

export function compareLabels(a, b) {
  const re = /(\d+)|(\D+)/g;
  const chunksA = String(a).match(re) ?? [];
  const chunksB = String(b).match(re) ?? [];
  const n = Math.min(chunksA.length, chunksB.length);
  for (let i = 0; i < n; i++) {
    const ca = chunksA[i];
    const cb = chunksB[i];
    const digitA = ca[0] >= '0' && ca[0] <= '9';
    const digitB = cb[0] >= '0' && cb[0] <= '9';
    if (digitA && digitB) {
      const diff = Number(ca) - Number(cb);
      if (diff !== 0) return diff;
    } else {
      const cmp = ca.localeCompare(cb, 'es');
      if (cmp !== 0) return cmp;
    }
  }
  return chunksA.length - chunksB.length;
}

// ---------- Cercanías Renfe (NAP): filtrado por núcleo + agrupación por línea ----------

// El GTFS de Renfe publica TODA España y una dirección por route_id (10T0001C1 ida,
// 10T0002C1 vuelta, sin direction_id). Además rellena los campos a ancho fijo con espacios
// y codifica en windows-1252 (iterCsvRows ya hace el fallback de encoding por línea).
// normalizeCercaniasFiles filtra el núcleo (prefijo 10T), reagrupa los route_ids por
// route_short_name en un routeId sintético 10T_<label> y deriva direction_id de las
// terminales reales de los trips (última parada; fallback por primera parada).

export function collapseSpaces(value) {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

// "Principe Pio      -Aeropuerto-T4" → "Principe Pio - Aeropuerto-T4": el guion separador
// va pegado a un lado (padding de ancho fijo) y NO debe tocarse el guion interno
// ("Aeropuerto-T4"). Solo se normaliza cuando hay espacio en algún lado del guion.
export function cleanCercaniasLineName(raw) {
  return collapseSpaces(raw)
    .replace(/\s+[-–]\s*/g, ' - ')
    .replace(/\s*[-–]\s+/g, ' - ')
    .trim();
}

function csvField(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tableBuffer(header, rows) {
  const lines = [header, ...rows.map((r) => r.map(csvField).join(','))];
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

/**
 * Escaneo único de stop_times: filtra las filas de los trips pedidos y devuelve por trip
 * la primera/última parada (por stop_sequence) y el conjunto de paradas usadas.
 * Las filas conservadas se reemiten tal cual (solo se re-codifican a UTF-8).
 */
export function filterCercaniasStopTimes(buf, wantedTripIds) {
  const kept = [];
  const terms = new Map();
  let rowsTotal = 0;
  let rowsKept = 0;
  if (!buf) return { buf, terms, rowsTotal, rowsKept };
  const rows = iterCsvRows(buf);
  const header = rows.next().value;
  for (const line of rows) {
    if (line === '') continue;
    rowsTotal++;
    const f = parseCsvLine(line);
    if (f.length < 5 || !wantedTripIds.has(f[0].trim())) continue;
    kept.push(line);
    rowsKept++;
    const stopId = f[3].trim();
    const seq = Number.parseInt(f[4], 10);
    const e = terms.get(f[0].trim());
    if (!e) {
      terms.set(f[0].trim(), {
        first: stopId,
        last: stopId,
        minSeq: seq,
        maxSeq: seq,
        stops: new Set([stopId]),
      });
    } else {
      e.stops.add(stopId);
      if (seq < e.minSeq) {
        e.minSeq = seq;
        e.first = stopId;
      }
      if (seq >= e.maxSeq) {
        e.maxSeq = seq;
        e.last = stopId;
      }
    }
  }
  const out = Buffer.from(`${header}\n${kept.join('\n')}\n`, 'utf8');
  return { buf: out, terms, rowsTotal, rowsKept };
}

function modeCounter(counter) {
  let best = null;
  let bestCount = -1;
  for (const [value, count] of counter) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Dirección de cada trip: dir 0 = hacia la terminal con más llegadas de la línea (T0),
 * dir 1 = hacia la segunda (T1). Variantes que acaban fuera de {T0,T1} (refuerzos
 * cortos) toman la dirección por su primera parada: si sale de T0 va hacia el lado T1.
 */
function cercaniasDirectionOf(line, term) {
  const [t0, t1] = line.terminals;
  if (term.last === t0) return 0;
  if (t1 !== undefined && term.last === t1) return 1;
  if (term.first === t0) return 1;
  if (t1 !== undefined && term.first === t1) return 0;
  return 0;
}

export function normalizeCercaniasFiles(files, options = {}) {
  const prefix = options.routeIdPrefix ?? '10T';

  const routeRows = parseGtfsTable(files['routes.txt']).filter(
    (r) => (r.route_id ?? '').trim().startsWith(prefix) && (r.route_short_name ?? '').trim() !== '',
  );
  const labelByRoute = new Map();
  for (const r of routeRows) labelByRoute.set(r.route_id.trim(), r.route_short_name.trim());

  const tripRows = [];
  for (const row of parseGtfsTable(files['trips.txt'])) {
    if (labelByRoute.has((row.route_id ?? '').trim())) tripRows.push(row);
  }

  const {
    buf: stopTimesBuf,
    terms,
    rowsTotal,
    rowsKept,
  } = filterCercaniasStopTimes(files['stop_times.txt'], new Set(tripRows.map((t) => t.trip_id)));
  const usedTrips = tripRows.filter((t) => terms.has(t.trip_id));

  const lines = new Map();
  const routeMaxStops = new Map();
  for (const t of usedTrips) {
    const label = labelByRoute.get(t.route_id.trim());
    let line = lines.get(label);
    if (!line) {
      line = { label, trips: [], nameCandidates: [], colors: new Map(), textColors: new Map() };
      lines.set(label, line);
    }
    line.trips.push(t);
    const stops = terms.get(t.trip_id).stops.size;
    if (stops > (routeMaxStops.get(t.route_id) ?? 0)) routeMaxStops.set(t.route_id, stops);
  }
  for (const r of routeRows) {
    const line = lines.get(labelByRoute.get(r.route_id.trim()));
    if (!line) continue;
    const color = normalizeColor(r.route_color);
    if (color) line.colors.set(color, (line.colors.get(color) ?? 0) + 1);
    const textColor = normalizeColor(r.route_text_color);
    if (textColor) line.textColors.set(textColor, (line.textColors.get(textColor) ?? 0) + 1);
    // nombre de línea = long_name de la variante MÁS LARGA con servicio (el corredor
    // completo; los refuerzos cortos darían nombres parciales); desempates estables
    const name = cleanCercaniasLineName(r.route_long_name);
    const stops = routeMaxStops.get(r.route_id.trim()) ?? 0;
    if (name && stops > 0) {
      line.nameCandidates.push({
        name,
        stops,
        twoPart: name.split(/\s+[-–]\s+/).filter(Boolean).length === 2 ? 1 : 0,
        routeId: r.route_id.trim(),
      });
    }
  }
  for (const line of lines.values()) {
    line.name =
      line.nameCandidates.sort(
        (a, b) =>
          b.stops - a.stops ||
          b.twoPart - a.twoPart ||
          b.name.length - a.name.length ||
          (a.routeId < b.routeId ? -1 : 1),
      )[0]?.name ?? '';
    // terminales T0/T1 por número de llegadas (empate: stop_id menor, determinista)
    const arrivals = new Map();
    for (const t of line.trips) {
      const last = terms.get(t.trip_id).last;
      arrivals.set(last, (arrivals.get(last) ?? 0) + 1);
    }
    line.terminals = [...arrivals.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 2)
      .map(([id]) => id);
  }

  const lineRouteId = (label) => `${prefix}_${label}`;
  const ordered = [...lines.values()].sort((a, b) => compareLabels(a.label, b.label));

  const routesOut = ordered.map((line) => [
    lineRouteId(line.label),
    '',
    line.label,
    line.name,
    '',
    '2',
    '',
    modeCounter(line.colors) ?? '',
    modeCounter(line.textColors) ?? '',
  ]);
  const tripsOut = usedTrips.map((t) => {
    const line = lines.get(labelByRoute.get(t.route_id.trim()));
    return [
      lineRouteId(line.label),
      t.service_id,
      t.trip_id,
      collapseSpaces(t.trip_headsign ?? ''),
      String(cercaniasDirectionOf(line, terms.get(t.trip_id))),
      (t.shape_id ?? '').trim(),
    ];
  });

  const filesOut = {
    ...files,
    'routes.txt': tableBuffer(
      'route_id,agency_id,route_short_name,route_long_name,route_desc,route_type,route_url,route_color,route_text_color',
      routesOut,
    ),
    'trips.txt': tableBuffer(
      'route_id,service_id,trip_id,trip_headsign,direction_id,shape_id',
      tripsOut,
    ),
    'stop_times.txt': stopTimesBuf,
    ...(options.version
      ? {
          'feed_info.txt': tableBuffer(
            'feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version',
            [
              [
                'Renfe Cercanias (NAP)',
                'https://www.renfe.com/es/es/cercanias',
                'es',
                '',
                '',
                options.version,
              ],
            ],
          ),
        }
      : {}),
  };

  const stats = {
    routesRaw: routeRows.length,
    lines: lines.size,
    trips: usedTrips.length,
    tripsWithoutTimes: tripRows.length - usedTrips.length,
    stopTimeRowsTotal: rowsTotal,
    stopTimeRowsKept: rowsKept,
  };
  return { files: filesOut, stats };
}

// ---------- ZIP (solo lectura, sin dependencias) ----------

const EOCD_SIG = 0x06054b50;
const CDE_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function readZip(buf) {
  const minStart = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('ZIP: EOCD no encontrado');
  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CDE_SIG) {
      throw new Error(`ZIP: entrada de directorio central inválida (#${i})`);
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    if (!name.endsWith('/')) {
      entries.set(name, { name, method, compressedSize, localHeaderOffset });
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function zipEntryBuffer(zipBuf, entry) {
  const lho = entry.localHeaderOffset;
  if (lho + 30 > zipBuf.length || zipBuf.readUInt32LE(lho) !== LFH_SIG) {
    throw new Error(`ZIP: cabecera local inválida para ${entry.name}`);
  }
  const nameLen = zipBuf.readUInt16LE(lho + 26);
  const extraLen = zipBuf.readUInt16LE(lho + 28);
  const dataStart = lho + 30 + nameLen + extraLen;
  const raw = zipBuf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return zlib.inflateRawSync(raw);
  throw new Error(`ZIP: método no soportado (${entry.method}) para ${entry.name}`);
}

// Desde 2026-11-05 los items de ArcGIS anidan el GTFS en una carpeta (google_transit_M89/,
// google_transit_M9/; ml y metro siguen en la raíz): se prefiere la entrada en raíz y si no
// existe se resuelve por sufijo /<carpeta>/<nombre> único (mismas reglas para los opcionales).
export function extractGtfsFiles(zipBuf) {
  const entries = readZip(zipBuf);
  const need = ['stops.txt', 'routes.txt', 'trips.txt', 'stop_times.txt'];
  const optional = [
    'calendar.txt',
    'calendar_dates.txt',
    'feed_info.txt',
    'shapes.txt',
    'frequencies.txt',
  ];
  const resolve = (name) => {
    if (entries.has(name)) return entries.get(name);
    const matches = [...entries.values()].filter((e) => e.name.endsWith('/' + name));
    if (matches.length > 1) {
      throw new Error(
        `GTFS: ${name} aparece en ${matches.length} carpetas del zip (${matches.map((e) => e.name).join(', ')})`,
      );
    }
    return matches[0] ?? null;
  };
  const out = {};
  for (const name of need) {
    if (!resolve(name)) throw new Error(`GTFS: falta ${name} en el zip`);
  }
  for (const name of [...need, ...optional]) {
    const entry = resolve(name);
    out[name] = entry ? zipEntryBuffer(zipBuf, entry) : null;
  }
  return out;
}

// ---------- Parseo GTFS ----------

export function parseStopTimes(buf, onRow) {
  const rows = iterCsvRows(buf);
  rows.next();
  let count = 0;
  let lastDep = null;
  for (const line of rows) {
    if (line === '') continue;
    const f = parseCsvLine(line);
    if (f.length < 5) continue;
    let dep = parseHms((f[2] || f[1]).trim());
    if (dep === null) dep = lastDep ?? 0;
    else lastDep = dep;
    const seq = Number.parseInt(f[4], 10);
    onRow(f[0].trim(), dep, Number.isNaN(seq) ? count : seq, f[3].trim());
    count++;
  }
  return count;
}

function round6(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null;
}

function modeOf(counter) {
  let best = null;
  let bestCount = -1;
  for (const [value, count] of counter) {
    if (count > bestCount || (count === bestCount && best === null)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

// dest modal por dirección (para el headsign de las direcciones del doc R2, consistente
// con detail/timetable que lo calculan en query time)
function modeDestByDirection(lineDoc) {
  const counters = new Map();
  for (const t of lineDoc.trips ?? []) {
    if (!t.dest) continue;
    let counter = counters.get(t.dir);
    if (!counter) {
      counter = new Map();
      counters.set(t.dir, counter);
    }
    counter.set(t.dest, (counter.get(t.dest) ?? 0) + 1);
  }
  const out = new Map();
  for (const [dir, counter] of counters) out.set(dir, modeOf(counter));
  return out;
}

function sortTripTimes(t) {
  for (let i = 1; i < t.seq.length; i++) {
    if (t.seq[i] < t.seq[i - 1]) {
      const idx = t.seq.map((_, i) => i).sort((a, b) => t.seq[a] - t.seq[b]);
      t.seq = idx.map((i) => t.seq[i]);
      t.dep = idx.map((i) => t.dep[i]);
      t.stop = idx.map((i) => t.stop[i]);
      return;
    }
  }
}

// ---------- Billete sencillo por parada (ANDROID_PETICIONES.md §7) ----------
// singleFares: ids de los productos `single` de src/data/fares.json que valen en cada
// parada (uno por cada tipo de línea que pare). Los calcula la ingesta, como la
// accesibilidad; los ids NO se renombra nunca: la app los guarda en caché. Los tests
// (tests/lib/crtm-ingest.test.mjs) verifican que cada id exista de verdad en el JSON.

export const SINGLE_FARE_PRODUCTS = {
  METRO_A: 'metro-a-single',
  METRO_NORTE: 'metro-norte-single',
  METRO_ESTE: 'metro-este-single',
  METRO_SUR: 'metro-sur-single',
  METRO_COMBINED: 'metro-ml-combined-single',
  METRO_OESTE: 'metro-oeste-single',
  TFM: 'tfm-single',
  URBAN: 'urban-single',
  INTERURBAN: 'interurban-single',
  PARLA: 'tranvia-parla-single',
};

// orden estable de los ids en stops:all y en el bloque stop de los tablones
const SINGLE_FARE_ORDER = [
  SINGLE_FARE_PRODUCTS.METRO_A,
  SINGLE_FARE_PRODUCTS.METRO_NORTE,
  SINGLE_FARE_PRODUCTS.METRO_ESTE,
  SINGLE_FARE_PRODUCTS.METRO_SUR,
  SINGLE_FARE_PRODUCTS.TFM,
  SINGLE_FARE_PRODUCTS.METRO_OESTE,
  SINGLE_FARE_PRODUCTS.PARLA,
  SINGLE_FARE_PRODUCTS.METRO_COMBINED,
  SINGLE_FARE_PRODUCTS.URBAN,
  SINGLE_FARE_PRODUCTS.INTERURBAN,
];

export function orderSingleFares(ids) {
  return SINGLE_FARE_ORDER.filter((id) => ids.has(id));
}

// Tramos concesionales del metro con billete propio: estaciones ENTRE las anclas (ambas
// incluidas) de la secuencia de la línea. El feed M4 de 2025 no publica MetroNorte,
// MetroEste ni TFM (L10 termina en Tres Olivos, L7 en Estadio Metropolitano, L9 en Puerta
// de Arganda): las anclas no aparecen, el bucket queda vacío y el tramo se reporta en
// counts.fares.tramosAusentes — no hay nada que clasificar mal mientras el feed no los traiga
const METRO_TRAMOS = [
  {
    label: '10',
    from: 'la granja',
    to: 'hospital infanta sofia',
    product: SINGLE_FARE_PRODUCTS.METRO_NORTE,
  },
  {
    label: '7',
    from: 'barrio del puerto',
    to: 'hospital del henares',
    product: SINGLE_FARE_PRODUCTS.METRO_ESTE,
  },
  {
    label: '9',
    from: 'puerta de arganda',
    to: 'arganda del rey',
    product: SINGLE_FARE_PRODUCTS.TFM,
  },
];

// Estaciones concretas con billete de subred (MetroSur): la L12 completa y las estaciones
// intercambiador de L10/L11 que el billete de MetroSur también cubre
const METRO_STATION_PRODUCTS = [
  { label: '12', station: null, product: SINGLE_FARE_PRODUCTS.METRO_SUR },
  { label: '11', station: 'la fortuna', product: SINGLE_FARE_PRODUCTS.METRO_SUR },
  { label: '10', station: 'joaquin vilumbrales', product: SINGLE_FARE_PRODUCTS.METRO_SUR },
  { label: '10', station: 'puerta del sur', product: SINGLE_FARE_PRODUCTS.METRO_SUR },
];

// Metro Ligero por línea: la ML1 se vende como "Metro Zona A" (billete de zona A incluido
// ML1), ML2/ML3 son MetroOeste y la ML4 es el Tranvía de Parla (billete propio)
const ML_LINE_PRODUCTS = new Map([
  ['ML1', SINGLE_FARE_PRODUCTS.METRO_A],
  ['ML2', SINGLE_FARE_PRODUCTS.METRO_OESTE],
  ['ML3', SINGLE_FARE_PRODUCTS.METRO_OESTE],
  ['ML4', SINGLE_FARE_PRODUCTS.PARLA],
]);

export function normStationName(raw) {
  return String(raw)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Mapa código → Set de ids single para las redes metro/ML, a partir de las secuencias de
 * las líneas (la dirección más larga) y el zone_id de cada parada. Reglas (tabla de
 * sencillos del CRTM/BOCM, corregidas por rowspan 2026-12-14):
 * - subred (MetroNorte/MetroEste/MetroSur/TFM): estación dentro del tramo o del set MetroSur
 * - resto de estaciones: zone A → sencillo de zona A (con la ML1, vía línea); zona B/C/E
 *   → combinado (el único billete que cubre el resto de la red); sin zona → sin dato
 * - una estación de subred en zona A (Puerta de Arganda cuando el feed traiga la TFM)
 *   admite TAMBIÉN el sencillo de zona A: se reporta en counts.fares.zoneAExtra
 * Pura para tests: no toca KV ni feeds.
 */
export function buildMetroSingleFares({ sequences, nameByCode, zoneByCode }) {
  const byCode = new Map();
  const add = (code, id) => {
    let set = byCode.get(code);
    if (!set) {
      set = new Set();
      byCode.set(code, set);
    }
    set.add(id);
  };
  const counts = {
    metroA: 0,
    norte: 0,
    este: 0,
    sur: 0,
    tfm: 0,
    combinado: 0,
    oeste: 0,
    parla: 0,
    zoneAExtra: [],
    tramosAusentes: [],
    mlUnknown: [],
  };
  const metroSequences = sequences.filter((s) => s.network === 'metro');
  const byLabel = new Map(metroSequences.map((s) => [s.label, s.stops]));
  const normSeq = (stops) => stops.map((code) => normStationName(nameByCode.get(code) ?? ''));

  // subredes por tramo (anclas inclusivas sobre la secuencia de la línea)
  for (const tramo of METRO_TRAMOS) {
    const stops = byLabel.get(tramo.label);
    if (!stops || stops.length === 0) {
      counts.tramosAusentes.push(tramo.label);
      continue;
    }
    const names = normSeq(stops);
    const fromIdx = names.indexOf(tramo.from);
    const toIdx = names.indexOf(tramo.to);
    if (fromIdx === -1 || toIdx === -1 || fromIdx > toIdx) {
      counts.tramosAusentes.push(tramo.label);
      continue;
    }
    for (let i = fromIdx; i <= toIdx; i++) add(stops[i], tramo.product);
  }
  // estaciones MetroSur (L12 completa + intercambiadores L10/L11)
  for (const rule of METRO_STATION_PRODUCTS) {
    const stops = byLabel.get(rule.label);
    if (!stops) continue;
    if (rule.station === null) {
      for (const code of stops) add(code, rule.product);
    } else {
      for (const code of stops) {
        if (normStationName(nameByCode.get(code) ?? '') === rule.station) add(code, rule.product);
      }
    }
  }
  // resto de estaciones de metro por corona + extra de zona A en subredes
  const seen = new Set();
  for (const { stops } of metroSequences) {
    for (const code of stops) {
      if (seen.has(code)) continue;
      seen.add(code);
      const bucket = byCode.get(code);
      const zone = zoneByCode.get(code) ?? null;
      if (!bucket || bucket.size === 0) {
        if (zone === 'A') {
          add(code, SINGLE_FARE_PRODUCTS.METRO_A);
          counts.metroA++;
        } else if (zone !== null) {
          add(code, SINGLE_FARE_PRODUCTS.METRO_COMBINED);
          counts.combinado++;
        } // sin zona: sin dato (no se inventa)
      } else if (zone === 'A') {
        add(code, SINGLE_FARE_PRODUCTS.METRO_A);
        counts.zoneAExtra.push(code);
      }
    }
  }
  // ML por línea (los códigos 10_* son propios de la red: no mezclan con metro)
  for (const seq of sequences) {
    if (seq.network !== 'ml') continue;
    const product = ML_LINE_PRODUCTS.get(seq.label);
    if (!product) {
      if (seq.stops.length > 0) counts.mlUnknown.push(seq.label);
      continue;
    }
    for (const code of seq.stops) {
      add(code, product);
      if (product === SINGLE_FARE_PRODUCTS.METRO_A) counts.metroA++;
      else if (product === SINGLE_FARE_PRODUCTS.METRO_OESTE) counts.oeste++;
      else counts.parla++;
    }
  }
  // los conteos por subred se cierran aquí (ya se añadieron todas las estaciones)
  for (const set of byCode.values()) {
    if (set.has(SINGLE_FARE_PRODUCTS.METRO_NORTE)) counts.norte++;
    if (set.has(SINGLE_FARE_PRODUCTS.METRO_ESTE)) counts.este++;
    if (set.has(SINGLE_FARE_PRODUCTS.METRO_SUR)) counts.sur++;
    if (set.has(SINGLE_FARE_PRODUCTS.TFM)) counts.tfm++;
  }
  return { byCode, counts };
}

export function buildArtifacts(feeds, munisByStopCode, options = {}) {
  // Modo catálogo: feeds con calendario caducado (gate de frescura) — se escriben sus
  // líneas/paradas/direcciones/geometría pero SIN services/trips (nunca horarios caducados)
  const catalogNetworks = options.catalogNetworks ?? new Set();
  // Redes cuya secuencia de paradas por dirección es la MÁS LARGA y no la modal
  // (cercanías: las variantes cortas son mayoría pero el corredor completo define la línea)
  const longestDirStopsNetworks = new Set(
    feeds.filter((f) => f.directionStops === 'longest').map((f) => f.network),
  );
  const catalogEndByNetwork = {};
  for (const feed of feeds) {
    if (catalogNetworks.has(feed.network))
      catalogEndByNetwork[feed.network] = feedCalendarEnd(feed.files);
  }
  const stopsArr = [];
  const stopIdxById = new Map();
  const stopIdByCode = new Map();
  const stopsDuplicated = { count: 0 };
  const codeCollisions = { count: 0 };
  for (const feed of feeds) {
    const nnMuni = feed.muniStrategy === 'nn';
    for (const row of parseGtfsTable(feed.files['stops.txt'])) {
      if (stopIdxById.has(row.stop_id)) {
        stopsDuplicated.count++;
        continue;
      }
      const code = publicStopCode(feed, row);
      if (stopIdByCode.has(code)) {
        codeCollisions.count++;
        continue;
      }
      const muni = nnMuni
        ? null
        : (munisByStopCode.get(row.stop_code) ??
          munisByStopCode.get(String(row.stop_code).padStart(5, '0')) ??
          null);
      stopIdByCode.set(code, row.stop_id);
      stopIdxById.set(row.stop_id, stopsArr.length);
      stopsArr.push({
        code,
        name: row.stop_name,
        address: row.stop_desc || null,
        lat: round6(row.stop_lat),
        lon: round6(row.stop_lon),
        zone: normalizeZone(row.zone_id),
        muni,
        nnMuni,
        linesSet: new Set(),
        netsSet: new Set(),
      });
    }
  }

  // Municipio de los feeds sin capa Postes (M4/M10): parada de bus con municipio resuelto
  // más cercana (haversine NN, umbral NN_MUNI_MAX_M; sin vecino → null)
  const nnStats = { total: 0, resolved: 0 };
  const muniRefs = stopsArr.filter((s) => !s.nnMuni && s.muni && s.lat !== null && s.lon !== null);
  if (muniRefs.length > 0) {
    for (const s of stopsArr) {
      if (!s.nnMuni) continue;
      nnStats.total++;
      if (s.lat === null || s.lon === null) continue;
      let best = null;
      let bestD = Infinity;
      for (const ref of muniRefs) {
        const d = haversineM(s.lat, s.lon, ref.lat, ref.lon);
        if (d < bestD) {
          bestD = d;
          best = ref;
        }
      }
      if (best && bestD <= NN_MUNI_MAX_M) {
        s.muni = best.muni;
        nnStats.resolved++;
      }
    }
  }

  const routesById = new Map();
  const feedVersions = {};
  for (const feed of feeds) {
    feedVersions[feed.network] = [];
    const routes = parseGtfsTable(feed.files['routes.txt']);
    for (const row of routes) {
      if (routesById.has(row.route_id)) continue;
      routesById.set(row.route_id, {
        routeId: row.route_id,
        label: row.route_short_name,
        name: row.route_long_name,
        url: normalizeRouteUrl(row.route_url),
        network: feed.network,
        municipality: null,
        color: normalizeColor(row.route_color),
        textColor: normalizeColor(row.route_text_color),
      });
    }
    for (const info of parseGtfsTable(feed.files['feed_info.txt'])) {
      if (info.feed_version && !feedVersions[feed.network].includes(info.feed_version)) {
        feedVersions[feed.network].push(info.feed_version);
      }
    }
    feedVersions[feed.network].sort();
  }

  const calendar = new Map();
  for (const feed of feeds) {
    for (const row of parseGtfsTable(feed.files['calendar.txt'])) {
      calendar.set(row.service_id, {
        days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(
          (d) => (row[d] === '1' ? 1 : 0),
        ),
        from: row.start_date || null,
        to: row.end_date || null,
      });
    }
  }
  const calendarDates = new Map();
  for (const feed of feeds) {
    for (const row of parseGtfsTable(feed.files['calendar_dates.txt'])) {
      const type = Number(row.exception_type);
      if (type !== 1 && type !== 2) continue;
      let exc = calendarDates.get(row.service_id);
      if (!exc) {
        exc = new Map();
        calendarDates.set(row.service_id, exc);
      }
      exc.set(row.date, type);
    }
  }

  const tripsById = new Map();
  const routeTrips = new Map();
  const orphan = { stopRefs: 0, routeRefs: 0, serviceRefs: 0 };
  const stopTimeRows = { count: 0 };
  const tripsWithoutTimes = { count: 0 };
  // Frequencies (metro): bandas por trip plantilla; no se materializan (~21k salidas → KV pequeño)
  const freqStats = {
    trips: 0,
    bands: 0,
    departures: 0,
    orphanRefs: 0,
    invalidRows: 0,
    indicativeDocs: 0,
  };
  // dest por trip desde trip_short_name (solo redes de bus: en ml/metro es el nombre del
  // corredor completo sin label y el headsign GTFS ya es la terminal — no se cuenta)
  const destStats = { conShortName: 0, conDest: 0, sinLabel: 0 };
  for (const feed of feeds) {
    for (const row of parseGtfsTable(feed.files['trips.txt'])) {
      if (tripsById.has(row.trip_id)) continue;
      const route = routesById.get(row.route_id);
      const serviceKnown = calendar.has(row.service_id) || calendarDates.has(row.service_id);
      if (!route) {
        orphan.routeRefs++;
        continue;
      }
      if (!serviceKnown) {
        orphan.serviceRefs++;
        continue;
      }
      const trip = {
        routeId: row.route_id,
        serviceId: row.service_id,
        headsign: row.trip_headsign || '',
        dest: null,
        dir: Number(row.direction_id) === 1 ? 1 : 0,
        shapeId: row.shape_id || null,
        dep: null,
        stopIdxs: null,
        offs: null,
        freq: null,
        ...(feed.rtTripIds ? { tid: row.trip_id } : {}),
      };
      if (route.network === 'interurban' || route.network === 'urban') {
        const shortName = (row.trip_short_name ?? '').trim();
        if (shortName) {
          destStats.conShortName++;
          const dest = cleanTripDest(shortName, route.label);
          if (dest) {
            trip.dest = dest;
            destStats.conDest++;
          } else {
            destStats.sinLabel++;
          }
        }
      }
      tripsById.set(row.trip_id, trip);
      let list = routeTrips.get(row.route_id);
      if (!list) {
        list = [];
        routeTrips.set(row.route_id, list);
      }
      list.push(row.trip_id);
    }
    const freqFile = feed.files['frequencies.txt'];
    if (freqFile) {
      const { byTrip, invalid } = parseFrequencies(freqFile);
      freqStats.invalidRows += invalid;
      for (const [tripId, bands] of byTrip) {
        const trip = tripsById.get(tripId);
        if (!trip) {
          // fila que referencia un trip inexistente (u orphan de ruta/servicio): observable, no aborta la run
          freqStats.orphanRefs += bands.length;
          continue;
        }
        trip.freq = bands;
        freqStats.trips++;
        freqStats.bands += bands.length;
        for (const b of bands) freqStats.departures += Math.ceil((b.to - b.from) / b.headway);
      }
    }
  }
  for (const feed of feeds) {
    let curId = null;
    let cur = null;
    const flush = () => {
      if (curId === null || !cur) return;
      sortTripTimes(cur);
      const trip = tripsById.get(curId);
      if (trip && cur.seq.length > 0) {
        trip.dep = cur.dep[0];
        trip.stopIdxs = cur.stop;
        trip.offs = cur.dep.map((d) => d - cur.dep[0]);
        // cercanías: dest por trip = nombre de la última parada (estación terminal real,
        // misma prioridad absoluta que el dest del widget en bus); no cuenta en destStats
        if (feed.destFromTripTerminal && trip.stopIdxs.length > 0) {
          const name = stopsArr[trip.stopIdxs[trip.stopIdxs.length - 1]]?.name;
          if (name) trip.dest = name.trim().slice(0, TRIP_DEST_MAX_CHARS);
        }
      }
      if (!trip) tripsWithoutTimes.count++;
    };
    const rowCount = parseStopTimes(feed.files['stop_times.txt'], (tripId, dep, seq, stopId) => {
      if (tripId !== curId) {
        flush();
        curId = tripId;
        cur = { seq: [], dep: [], stop: [] };
      }
      const stopIdx = stopIdxById.get(stopId);
      if (stopIdx === undefined) {
        orphan.stopRefs++;
        return;
      }
      cur.seq.push(seq);
      cur.dep.push(dep);
      cur.stop.push(stopIdx);
    });
    flush();
    stopTimeRows.count += rowCount;
  }

  const routeMuni = new Map();
  const routesWithoutData = new Map();
  for (const [routeId, tripIds] of routeTrips) {
    const route = routesById.get(routeId);
    const muniCounts = new Map();
    let used = 0;
    for (const tripId of tripIds) {
      const trip = tripsById.get(tripId);
      if (!trip.stopIdxs) {
        tripsWithoutTimes.count++;
        continue;
      }
      used++;
      for (const si of trip.stopIdxs) {
        stopsArr[si].linesSet.add(route.label);
        stopsArr[si].netsSet.add(route.network);
        const m = stopsArr[si].muni;
        if (m) muniCounts.set(m, (muniCounts.get(m) ?? 0) + 1);
      }
    }
    if (used === 0) {
      // trips declarados pero sin stop_times: el feed no aporta datos usables de la ruta
      // (se registra para applyRetention en vez de perderla del universo de líneas)
      routesWithoutData.set(routeId, route);
      routeTrips.delete(routeId);
      continue;
    }
    routeMuni.set(routeId, modeOf(muniCounts));
  }
  for (const route of routesById.values()) {
    // rutas declaradas en routes.txt sin ninguna fila en trips.txt (regresión del feed
    // v20261205 de ArcGIS: 223/224/224A... declaradas sin viajes) → candidatas a retención
    if (!routeTrips.has(route.routeId)) routesWithoutData.set(route.routeId, route);
  }

  // Heurística de shapes: para cada línea y dirección, el shape del trip con MÁS PARADAS
  // de esa dirección (la variante más larga suele cubrir todo el recorrido; los recortes
  // bonificados/desvíos tienen menos paradas). Solo trips con shape_id propio.
  const shapeSelection = new Map();
  for (const [routeId, tripIds] of routeTrips) {
    const byDir = new Map();
    for (const tripId of tripIds) {
      const trip = tripsById.get(tripId);
      if (!trip.stopIdxs || !trip.shapeId) continue;
      const best = byDir.get(trip.dir);
      if (!best || trip.stopIdxs.length > best.stopCount) {
        byDir.set(trip.dir, { shapeId: trip.shapeId, stopCount: trip.stopIdxs.length });
      }
    }
    if (byDir.size > 0) shapeSelection.set(routeId, byDir);
  }

  const stops = [];
  let muniResolved = 0;
  for (const s of stopsArr) {
    if (s.linesSet.size === 0) continue;
    if (s.muni) muniResolved++;
    stops.push({
      code: s.code,
      name: s.name,
      address: s.address,
      lat: s.lat,
      lon: s.lon,
      zone: s.zone,
      municipality: s.muni,
      lines: [...s.linesSet].sort(compareLabels),
    });
  }
  stops.sort((a, b) => compareLabels(a.code, b.code));
  const muniCoverage = stops.length > 0 ? muniResolved / stops.length : 0;
  for (const [routeId, muni] of routeMuni) {
    routesById.get(routeId).municipality = muni;
  }

  const lineDocs = new Map();
  // Redes con tid serializado (join con GTFS-RT); rtStats como alarma de deriva en meta
  const rtNetworks = new Set(feeds.filter((f) => f.rtTripIds).map((f) => f.network));
  const rtStats = { tripsWithTid: 0 };
  const buildService = (serviceId) => {
    const cal = calendar.get(serviceId);
    const exc = calendarDates.get(serviceId);
    return {
      id: serviceId,
      days: cal ? cal.days : [0, 0, 0, 0, 0, 0, 0],
      from: cal ? cal.from : null,
      to: cal ? cal.to : null,
      exceptions: exc ? Object.fromEntries(exc) : {},
    };
  };
  for (const [routeId, tripIds] of routeTrips) {
    const route = routesById.get(routeId);
    const catalog = catalogNetworks.has(route.network);
    const dirStats = new Map();
    const svcIds = [];
    const svcIndex = new Map();
    const svcPatterns = new Map();
    const trips = [];
    // catálogo con frequencies.txt (p. ej. metro stale): bandas agrupadas por dirección y
    // patrón de calendario — el worker las sirve como "cada cuánto pasa aprox.", nunca
    // como horario materializados (indicativeFreq del doc)
    const indicative = new Map();
    for (const tripId of tripIds) {
      const trip = tripsById.get(tripId);
      if (!trip.stopIdxs) continue;
      let stats = dirStats.get(trip.dir);
      if (!stats) {
        stats = { headsigns: new Map(), sequences: new Map() };
        dirStats.set(trip.dir, stats);
      }
      if (trip.headsign)
        stats.headsigns.set(trip.headsign, (stats.headsigns.get(trip.headsign) ?? 0) + 1);
      const seqKey = trip.stopIdxs.join('.');
      const seqEntry = stats.sequences.get(seqKey) ?? { count: 0, seq: trip.stopIdxs };
      seqEntry.count++;
      stats.sequences.set(seqKey, seqEntry);
      if (!catalog && !svcIndex.has(trip.serviceId)) {
        const svc = buildService(trip.serviceId);
        const pattern = JSON.stringify([svc.days, svc.from, svc.to, svc.exceptions]);
        let idx = svcPatterns.get(pattern);
        if (idx === undefined) {
          idx = svcIds.length;
          svcIds.push(trip.serviceId);
          svcPatterns.set(pattern, idx);
        }
        svcIndex.set(trip.serviceId, idx);
      }
      if (catalog && trip.freq) {
        const svc = buildService(trip.serviceId);
        const patternKey = JSON.stringify([svc.days, svc.from, svc.to]);
        let byPattern = indicative.get(trip.dir);
        if (!byPattern) {
          byPattern = new Map();
          indicative.set(trip.dir, byPattern);
        }
        let pattern = byPattern.get(patternKey);
        if (!pattern) {
          pattern = { days: svc.days, bands: [] };
          byPattern.set(patternKey, pattern);
        }
        pattern.bands.push(...trip.freq);
      }
      if (!catalog) trips.push(trip);
    }
    // Primera salida efectiva: dep en trips con horario exacto, min(from) en trips plantilla
    const firstDep = (t) => (t.freq ? Math.min(...t.freq.map((b) => b.from)) : t.dep);
    if (!catalog)
      trips.sort((a, b) => firstDep(a) - firstDep(b) || a.headsign.localeCompare(b.headsign));
    const directions = [...dirStats.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([dir, stats]) => {
        const seqEntries = [...stats.sequences.values()];
        const chosen = longestDirStopsNetworks.has(route.network)
          ? seqEntries.reduce((a, b) =>
              b.seq.length > a.seq.length || (b.seq.length === a.seq.length && b.count > a.count)
                ? b
                : a,
            )
          : modeOf(new Map(seqEntries.map((e) => [e, e.count])));
        return {
          id: dir,
          headsign: modeOf(stats.headsigns) ?? route.name,
          stops: chosen.seq.map((si) => stopsArr[si].code),
        };
      });
    let indicativeFreq = null;
    if (catalog && indicative.size > 0) {
      indicativeFreq = {
        feedVersions: feedVersions[route.network] ?? [],
        directions: [...indicative.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([dir, byPattern]) => ({
            id: dir,
            patterns: [...byPattern.values()].map((p) => ({
              days: p.days,
              bands: mergeFreqBands(p.bands),
            })),
          })),
      };
      freqStats.indicativeDocs++;
    }
    lineDocs.set(routeId, {
      routeId,
      label: route.label,
      name: route.name,
      network: route.network,
      municipality: route.municipality,
      url: route.url,
      ...(route.color ? { color: route.color } : {}),
      ...(route.textColor ? { textColor: route.textColor } : {}),
      directions,
      ...(indicativeFreq ? { indicativeFreq } : {}),
      ...(catalog
        ? {
            noSchedule: {
              calendarEnd: catalogEndByNetwork[route.network] ?? null,
              feedVersions: feedVersions[route.network] ?? [],
            },
          }
        : {
            services: svcIds.map((serviceId) => buildService(serviceId)),
            trips: trips.map((t) => {
              const withTid = rtNetworks.has(route.network) && t.tid;
              if (withTid) rtStats.tripsWithTid++;
              return {
                dir: t.dir,
                svc: svcIndex.get(t.serviceId),
                headsign: t.headsign,
                ...(t.dest ? { dest: t.dest } : {}),
                ...(withTid ? { tid: t.tid } : {}),
                ...(t.freq ? { freq: t.freq } : { dep: t.dep }),
                stops: t.stopIdxs.map((si, i) => `${stopsArr[si].code}@${t.offs[i]}`),
              };
            }),
          }),
    });
  }

  const lines = [...routesById.values()]
    .filter((r) => lineDocs.has(r.routeId))
    .map((r) => ({
      label: r.label,
      routeId: r.routeId,
      name: r.name,
      network: r.network,
      municipality: r.municipality,
      url: r.url,
      ...(r.color ? { color: r.color } : {}),
      ...(r.textColor ? { textColor: r.textColor } : {}),
      ...(catalogNetworks.has(r.network) ? { noSchedule: true } : {}),
    }))
    .sort((a, b) => a.network.localeCompare(b.network) || compareLabels(a.label, b.label));

  // singleFares (ANDROID_PETICIONES §7): billete(s) sencillo(s) que valen en cada parada.
  // Metro/ML por clasificador (tramos de subred + coronas); bus por redes que la sirven;
  // cercanías [] a propósito: las zonas de billete de Renfe (1-7 + Verde) NO son las coronas
  // del CRTM (verificado 2026-12-14 contra el mapa oficial de Renfe) — la app pinta la tabla
  // por número de zonas y nunca se adivina la zona de la estación
  const netsByCode = new Map(stopsArr.map((s) => [s.code, s.netsSet]));
  const nameByCode = new Map(stopsArr.map((s) => [s.code, s.name]));
  const zoneByCode = new Map(stopsArr.map((s) => [s.code, s.zone]));
  const metroSequences = [...lineDocs.values()]
    .filter((d) => d.network === 'metro' || d.network === 'ml')
    .map((d) => {
      const longest = d.directions.reduce(
        (best, dir) => (dir.stops.length > (best?.stops.length ?? 0) ? dir : best),
        null,
      );
      return { label: d.label, network: d.network, stops: longest ? longest.stops : [] };
    });
  const singleFaresMap = buildMetroSingleFares({
    sequences: metroSequences,
    nameByCode,
    zoneByCode,
  });
  const busCounts = { urban: 0, interurban: 0, both: 0, cercanias: 0 };
  for (const stop of stops) {
    const ids = new Set(singleFaresMap.byCode.get(stop.code) ?? []);
    const nets = netsByCode.get(stop.code);
    const isUrban = nets?.has('urban') ?? false;
    const isInterurban = nets?.has('interurban') ?? false;
    if (isUrban) ids.add(SINGLE_FARE_PRODUCTS.URBAN);
    if (isInterurban) ids.add(SINGLE_FARE_PRODUCTS.INTERURBAN);
    if (isUrban && isInterurban) busCounts.both++;
    else if (isUrban) busCounts.urban++;
    else if (isInterurban) busCounts.interurban++;
    if (nets?.has('cercanias')) busCounts.cercanias++;
    stop.singleFares = orderSingleFares(ids);
  }
  const faresCounts = {
    ...singleFaresMap.counts,
    urban: busCounts.urban,
    interurban: busCounts.interurban,
    urbanAndInterurban: busCounts.both,
    cercaniasSinDato: busCounts.cercanias,
  };

  const routesCounts = {};
  for (const r of routesById.values()) routesCounts[r.network] = (routesCounts[r.network] ?? 0) + 1;
  const lineDocsCounts = {};
  for (const d of lineDocs.values())
    lineDocsCounts[d.network] = (lineDocsCounts[d.network] ?? 0) + 1;

  const counts = {
    networks: feeds.filter((f) => !catalogNetworks.has(f.network)).map((f) => f.network),
    catalogNetworks: feeds.filter((f) => catalogNetworks.has(f.network)).map((f) => f.network),
    stopsRaw: stopsArr.length,
    stopsKept: stops.length,
    muniResolved,
    muniCoverage,
    nnMuni: nnStats,
    routes: routesCounts,
    lineDocs: lineDocsCounts,
    routesWithoutService: routesById.size - lineDocs.size,
    trips: tripsById.size,
    stopTimeRows: stopTimeRows.count,
    frequencies: freqStats,
    dest: destStats,
    rt: rtStats,
    orphan,
    tripsWithoutTimes: tripsWithoutTimes.count,
    stopsDuplicated: stopsDuplicated.count,
    codeCollisions: codeCollisions.count,
    fares: faresCounts,
    feedVersions,
  };

  return { stops, lines, lineDocs, shapeSelection, counts, routesWithoutData, catalogNetworks };
}

/**
 * Retención de líneas: una ruta declarada en routes.txt sin trips en el feed actual NO
 * desaparece del universo (regresión real del canal ArcGIS 2026-12-11: la v20261205 dejó
 * 19 rutas interurbanas sin viajes — 223/224/224A/226/227/229, familia 72x... — y la purga
 * borró líneas operativas de chips/buscador/fichas/paradas/geometría).
 *
 * - Doc previo en KV (última publicación con datos, dentro de la ventana de retención):
 *   se conserva ÍNTEGRO (services/trips/directions, y su geometría R2 se protege de la
 *   purga en main) marcado `retained` → el read side sirve sus salidas como stale con el
 *   motivo claro. La identidad declarada AHORA (label/name/url/color) prevalece; el
 *   municipio y los horarios viajan del doc previo.
 * - Sin doc previo (o caducado la retención): entrada de catálogo con
 *   noSchedule.reason='no-trips' — la línea es visible (chips/buscador/detail) aunque no
 *   haya horarios conocidos, mismo patrón que las redes en catálogo por calendario.
 * - stops:all reinyecta las paradas del artefacto anterior servidas solo por líneas
 *   retenidas y re-añade sus labels a las paradas existentes.
 *
 * previous.docs/previous.stops los lee main() de KV ANTES de llamar (solo cuando hay
 * candidatas); previous.feedVersionByNetwork permite fechar el doc retenido con la
 * versión del feed que lo escribió (meta de la run anterior).
 */
// Días entre fechas YYYY-MM-DD (ventana de retención; compartida por applyRetention y
// carryUnavailableFeed)
const daysBetweenYmd = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

// Códigos de parada de un doc previo: viajan en trips ('code@offset') y en las
// direcciones (secuencia canónica por dirección)
function docStopCodes(prev) {
  const codes = new Set();
  for (const trip of prev.trips ?? []) {
    for (const entry of trip.stops ?? []) codes.add(String(entry).split('@')[0]);
  }
  for (const dir of prev.directions ?? []) {
    for (const code of dir.stops ?? []) codes.add(code);
  }
  return codes;
}

export function applyRetention(artifacts, previous, options = {}) {
  const {
    docs: prevDocs = new Map(),
    stops: prevStops = [],
    feedVersionByNetwork = {},
  } = previous ?? {};
  const now = options.now ?? Date.now();
  const maxDays = options.retentionMaxDays ?? RETENTION_MAX_DAYS;
  const catalog = artifacts.catalogNetworks ?? new Set();
  const gap = [...artifacts.routesWithoutData.values()].filter((r) => !catalog.has(r.network));
  if (gap.length === 0) return artifacts;

  const todayIso = new Date(now).toISOString().slice(0, 10);
  const prevStopByCode = new Map(prevStops.map((s) => [s.code, s]));
  const carried = [];
  const noScheduleRoutes = [];
  const feedVersions = artifacts.counts.feedVersions ?? {};
  // códigos de parada a reinyectar/re-etiquetar por ruta retenida (segunda pasada, con el
  // universo final de líneas ya conocido para filtrar labels extintos)
  const carriedCodesByRoute = new Map();

  for (const route of gap) {
    const prev = prevDocs.get(route.routeId);
    const withinWindow =
      prev?.retained?.since === undefined ||
      daysBetweenYmd(prev.retained.since, todayIso) <= maxDays;
    const usable =
      prev &&
      Array.isArray(prev.services) &&
      Array.isArray(prev.trips) &&
      prev.trips.length > 0 &&
      Array.isArray(prev.directions) &&
      !prev.noSchedule &&
      withinWindow;

    if (usable) {
      const retained = prev.retained ?? {
        since: todayIso,
        ...(feedVersionByNetwork[route.network]
          ? { feedVersion: feedVersionByNetwork[route.network] }
          : {}),
      };
      artifacts.lineDocs.set(route.routeId, {
        routeId: route.routeId,
        label: route.label,
        name: route.name,
        network: route.network,
        municipality: prev.municipality ?? null,
        url: route.url,
        ...(route.color ? { color: route.color } : {}),
        ...(route.textColor ? { textColor: route.textColor } : {}),
        directions: prev.directions,
        services: prev.services,
        trips: prev.trips,
        retained,
      });
      artifacts.lines.push({
        label: route.label,
        routeId: route.routeId,
        name: route.name,
        network: route.network,
        municipality: prev.municipality ?? null,
        url: route.url,
        ...(route.color ? { color: route.color } : {}),
        ...(route.textColor ? { textColor: route.textColor } : {}),
      });
      carried.push(route.routeId);

      carriedCodesByRoute.set(route.routeId, { route, codes: docStopCodes(prev), prev });
    } else {
      // sin datos previos (o retención caducada): catálogo — la línea EXISTE sin horarios
      artifacts.lineDocs.set(route.routeId, {
        routeId: route.routeId,
        label: route.label,
        name: route.name,
        network: route.network,
        municipality: route.municipality ?? null,
        url: route.url,
        ...(route.color ? { color: route.color } : {}),
        ...(route.textColor ? { textColor: route.textColor } : {}),
        directions: [],
        noSchedule: {
          reason: 'no-trips',
          calendarEnd: null,
          feedVersions: feedVersions[route.network] ?? [],
        },
      });
      artifacts.lines.push({
        label: route.label,
        routeId: route.routeId,
        name: route.name,
        network: route.network,
        municipality: route.municipality ?? null,
        url: route.url,
        ...(route.color ? { color: route.color } : {}),
        ...(route.textColor ? { textColor: route.textColor } : {}),
        noSchedule: true,
      });
      noScheduleRoutes.push(route.routeId);
    }
  }

  injectRetainedStops(artifacts, carriedCodesByRoute, prevStopByCode);
  recountInjectedArtifacts(artifacts);
  artifacts.counts.retention = { carried, noSchedule: noScheduleRoutes };
  return artifacts;
}

// Segunda pasada de la retención: fusión de paradas con el universo final de labels (los
// de las líneas actuales + retenidas; un label de una línea extinta de la parada previa
// no viaja) + billete por red de la línea retenida. Idempotente: la comparten
// applyRetention y carryUnavailableFeed (cada red caída re-pasa sobre el universo ya
// crecido y las reinyecciones convergen)
function injectRetainedStops(artifacts, carriedCodesByRoute, prevStopByCode) {
  const validLabels = new Set(artifacts.lines.map((l) => l.label));
  const stopByCode = new Map(artifacts.stops.map((s) => [s.code, s]));
  for (const { route, codes } of carriedCodesByRoute.values()) {
    // billete de la línea retenida (bus: por red; metro/ML/cercanías no aportan producto aquí)
    const retainedFareId =
      route.network === 'urban'
        ? SINGLE_FARE_PRODUCTS.URBAN
        : route.network === 'interurban'
          ? SINGLE_FARE_PRODUCTS.INTERURBAN
          : null;
    for (const code of codes) {
      const current = stopByCode.get(code);
      if (current) {
        if (!current.lines.includes(route.label)) {
          current.lines.push(route.label);
          current.lines.sort(compareLabels);
        }
        if (retainedFareId && !(current.singleFares ?? []).includes(retainedFareId)) {
          current.singleFares = orderSingleFares(
            new Set([...(current.singleFares ?? []), retainedFareId]),
          );
        }
        continue;
      }
      const prevStop = prevStopByCode.get(code);
      if (prevStop) {
        // singleFares: bus por red de la línea retenida (el doc previo puede traer labels
        // extintos: no hereda); metro/ML conservan las del doc previo (el "bucket" de una
        // estación no cambia con la retención)
        const retainedFares =
          retainedFareId !== null ? new Set([retainedFareId]) : new Set(prevStop.singleFares ?? []);
        const entry = {
          code: prevStop.code,
          name: prevStop.name,
          address: prevStop.address ?? null,
          lat: prevStop.lat ?? null,
          lon: prevStop.lon ?? null,
          zone: prevStop.zone ?? null,
          municipality: prevStop.municipality ?? null,
          lines: [...new Set([...(prevStop.lines ?? []), route.label])]
            .filter((l) => validLabels.has(l))
            .sort(compareLabels),
          singleFares: orderSingleFares(retainedFares),
        };
        artifacts.stops.push(entry);
        stopByCode.set(code, entry);
      }
    }
  }
}

// Orden y counts coherentes tras las inyecciones de retención (c.retention la asigna
// cada caller con sus propias listas)
function recountInjectedArtifacts(artifacts) {
  artifacts.lines.sort(
    (a, b) => a.network.localeCompare(b.network) || compareLabels(a.label, b.label),
  );
  artifacts.stops.sort((a, b) => compareLabels(a.code, b.code));
  const muniResolved = artifacts.stops.filter((s) => s.municipality).length;
  const lineDocsCounts = {};
  for (const d of artifacts.lineDocs.values())
    lineDocsCounts[d.network] = (lineDocsCounts[d.network] ?? 0) + 1;
  const c = artifacts.counts;
  c.stopsKept = artifacts.stops.length;
  c.muniResolved = muniResolved;
  c.muniCoverage = artifacts.stops.length > 0 ? muniResolved / artifacts.stops.length : 0;
  c.lineDocs = lineDocsCounts;
}

/**
 * Retención a NIVEL DE FEED (2026-12-17): la fuente de una red cae del todo (item de
 * ArcGIS retirado con 403, dataset del NAP muerto, red) → la run NO se tumba: se
 * conservan las líneas/paradas/geometría de esa red de la ÚLTIMA publicación y el resto
 * de redes se refresca con normalidad. El universo de la red se toma del lines:all
 * previo de KV (sin feed no hay routes.txt que declararlo). Tres casos por línea:
 *  - doc previo con horarios → conservado íntegro marcado `retained` (el worker sirve
 *    sus salidas stale con data.retained, igual que la retención por ruta) durante
 *    RETENTION_MAX_DAYS desde la primera run que lo observó caído; después degrada a
 *    catálogo 'feed-unavailable' (nunca horarios eternos de un feed muerto)
 *  - doc previo de catálogo (red que ya estaba stale) → conservado VERBATIM: sigue
 *    diciendo "feed caducado hasta X" con sus frecuencias indicativas y direcciones,
 *    que sigue siendo el estado honesto aunque la fuente además haya caído
 *  - sin doc previo → entrada de catálogo `noSchedule.reason:'feed-unavailable'`
 *    (línea visible sin horarios; sin doc no hay secuencia de paradas que reinyectar)
 * Los routeIds conservados viajan en counts.retention (carried / catalogCarried /
 * noSchedule) → sus geometrías R2 quedan protegidas de la purga como las retenidas.
 */
export function carryUnavailableFeed(artifacts, network, previous, options = {}) {
  const {
    lines: prevLines = [],
    docs: prevDocs = new Map(),
    stops: prevStops = [],
    feedVersionByNetwork = {},
  } = previous ?? {};
  const now = options.now ?? Date.now();
  const maxDays = options.retentionMaxDays ?? RETENTION_MAX_DAYS;
  const todayIso = new Date(now).toISOString().slice(0, 10);
  const feedVersion = feedVersionByNetwork[network] ?? null;
  const prevStopByCode = new Map(prevStops.map((s) => [s.code, s]));
  const carried = [];
  const catalogCarried = [];
  const noScheduleRoutes = [];
  const carriedCodesByRoute = new Map();

  for (const line of prevLines) {
    if (line.network !== network) continue;
    const route = {
      routeId: line.routeId,
      label: line.label,
      name: line.name,
      network,
      municipality: line.municipality ?? null,
      url: line.url ?? null,
      ...(line.color ? { color: line.color } : {}),
      ...(line.textColor ? { textColor: line.textColor } : {}),
    };
    const prev = prevDocs.get(line.routeId);
    const withinWindow =
      prev?.retained?.since === undefined ||
      daysBetweenYmd(prev.retained.since, todayIso) <= maxDays;
    const usable =
      prev &&
      Array.isArray(prev.services) &&
      Array.isArray(prev.trips) &&
      prev.trips.length > 0 &&
      Array.isArray(prev.directions) &&
      !prev.noSchedule &&
      withinWindow;

    if (usable) {
      const retained = prev.retained ?? {
        since: todayIso,
        ...(feedVersion ? { feedVersion } : {}),
      };
      artifacts.lineDocs.set(line.routeId, {
        routeId: line.routeId,
        label: line.label,
        name: line.name,
        network,
        municipality: prev.municipality ?? line.municipality ?? null,
        url: prev.url ?? line.url ?? null,
        ...(line.color ? { color: line.color } : {}),
        ...(line.textColor ? { textColor: line.textColor } : {}),
        directions: prev.directions,
        services: prev.services,
        trips: prev.trips,
        retained,
      });
      artifacts.lines.push({ ...route });
      carried.push(line.routeId);
      carriedCodesByRoute.set(line.routeId, { route, codes: docStopCodes(prev), prev });
    } else if (prev?.noSchedule) {
      // red que ya estaba en modo catálogo: el doc se conserva VERBATIM (calendarEnd,
      // frecuencias indicativas y direcciones intactas) — su mensaje de feed caducado
      // sigue siendo el estado honesto
      artifacts.lineDocs.set(line.routeId, prev);
      artifacts.lines.push({ ...route, noSchedule: true });
      catalogCarried.push(line.routeId);
      carriedCodesByRoute.set(line.routeId, { route, codes: docStopCodes(prev), prev });
    } else {
      // sin doc previo (o retención caducada): catálogo feed-unavailable — la línea
      // existe sin horarios; sin doc no hay paradas que reinyectar
      artifacts.lineDocs.set(line.routeId, {
        ...route,
        directions: [],
        noSchedule: {
          reason: 'feed-unavailable',
          calendarEnd: null,
          feedVersions: feedVersion ? [feedVersion] : [],
        },
      });
      artifacts.lines.push({ ...route, noSchedule: true });
      noScheduleRoutes.push(line.routeId);
    }
  }

  injectRetainedStops(artifacts, carriedCodesByRoute, prevStopByCode);
  recountInjectedArtifacts(artifacts);
  const c = artifacts.counts;
  const retention = c.retention ?? { carried: [], noSchedule: [] };
  c.retention = {
    carried: [...retention.carried, ...carried],
    noSchedule: [...(retention.noSchedule ?? []), ...noScheduleRoutes],
    ...(catalogCarried.length > 0 ? { catalogCarried } : {}),
  };
  return { carried, catalogCarried, noSchedule: noScheduleRoutes };
}

export function validateArtifacts(artifacts) {
  const { counts, stops, lines, lineDocs } = artifacts;
  const errors = [];
  const c = counts;
  if (c.stopsKept < LIMITS.MIN_STOPS) {
    errors.push(`paradas referenciadas ${c.stopsKept} < mínimo ${LIMITS.MIN_STOPS}`);
  }
  // Mínimos solo para las redes activas de la run: un feed en modo catálogo (p. ej. metro
  // stale) no computa para los mínimos ni puede bloquear la validación del resto
  const activeNetworks = new Set(c.networks ?? Object.keys(LIMITS.MIN_ROUTES));
  for (const network of Object.keys(LIMITS.MIN_ROUTES)) {
    if (!activeNetworks.has(network)) continue;
    if ((c.lineDocs[network] ?? 0) < LIMITS.MIN_ROUTES[network]) {
      errors.push(
        `líneas con servicio ${network} ${c.lineDocs[network] ?? 0} < mínimo ${LIMITS.MIN_ROUTES[network]}`,
      );
    }
  }
  if (c.trips < LIMITS.MIN_TRIPS) errors.push(`trips ${c.trips} < mínimo ${LIMITS.MIN_TRIPS}`);
  if (c.stopTimeRows < LIMITS.MIN_STOP_TIME_ROWS) {
    errors.push(`filas stop_times ${c.stopTimeRows} < mínimo ${LIMITS.MIN_STOP_TIME_ROWS}`);
  }
  if (c.orphan.stopRefs > 0) errors.push(`${c.orphan.stopRefs} referencias a paradas inexistentes`);
  if (c.orphan.routeRefs > 0) errors.push(`${c.orphan.routeRefs} trips con ruta inexistente`);
  if (c.orphan.serviceRefs > 0)
    errors.push(`${c.orphan.serviceRefs} trips con servicio desconocido`);
  if (c.codeCollisions > 0)
    errors.push(`${c.codeCollisions} códigos de parada duplicados entre redes`);
  if (c.frequencies.departures > LIMITS.MAX_FREQ_DEPARTURES) {
    errors.push(
      `frequencies: ${c.frequencies.departures} salidas expandibles > máximo ${LIMITS.MAX_FREQ_DEPARTURES}`,
    );
  }
  if (c.muniCoverage < LIMITS.MIN_MUNI_COVERAGE) {
    errors.push(
      `cobertura de municipio ${(c.muniCoverage * 100).toFixed(1)}% < ${LIMITS.MIN_MUNI_COVERAGE * 100}%`,
    );
  }
  if (stops.length === 0) errors.push('caché de paradas vacío');
  if (lines.length === 0) errors.push('caché de líneas vacío');
  if (lineDocs.size === 0) errors.push('sin documentos de línea');
  for (const routeId of lineDocs.keys()) {
    // El routeId viaja del feed a claves KV/R2 de producción: charset y longitud acotados
    // (un id de >512B haría fallar el kvPut de forma no reintentable a mitad de run)
    if (!/^[\w.-]{1,64}$/.test(routeId)) {
      errors.push(`routeId no válido como clave KV/R2: ${JSON.stringify(routeId).slice(0, 60)}`);
      break;
    }
  }
  for (const [value, name] of [
    [JSON.stringify(stops), KV_KEYS.STOPS_ALL],
    [JSON.stringify({ count: lines.length, lines }), KV_KEYS.LINES_ALL],
  ]) {
    if (Buffer.byteLength(value) > LIMITS.MAX_VALUE_BYTES) {
      errors.push(`${name} excede ${(LIMITS.MAX_VALUE_BYTES / 1048576) | 0} MB`);
    }
  }
  for (const [routeId, doc] of lineDocs) {
    const size = Buffer.byteLength(JSON.stringify(doc));
    if (size > LIMITS.MAX_VALUE_BYTES) {
      errors.push(
        `crtm:line:${routeId} excede el tamaño máximo (${(size / 1048576).toFixed(1)} MB)`,
      );
      break;
    }
  }
  return errors;
}

// ---------- Shapes (geometría de recorridos → R2) ----------

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function round5(value) {
  return Math.round(value * 1e5) / 1e5;
}

/**
 * Lee shapes.txt (streaming) conservando solo los shape_id pedidos.
 * Devuelve Map<shapeId, [[lon,lat],...]> ordenado por shape_pt_sequence
 * (con duplicados consecutivos tras el redondeo eliminados).
 */
export function parseShapePoints(buf, neededShapeIds) {
  const collected = new Map();
  if (!buf) return collected;
  const rows = iterCsvRows(buf);
  const header = parseCsvRow(rows.next().value);
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  const iId = col.shape_id ?? 0;
  const iLat = col.shape_pt_lat ?? 1;
  const iLon = col.shape_pt_lon ?? 2;
  const iSeq = col.shape_pt_sequence ?? 3;
  for (const line of rows) {
    if (line === '') continue;
    const f = parseCsvLine(line);
    if (f.length < 4) continue;
    const shapeId = f[iId].trim();
    if (!neededShapeIds.has(shapeId)) continue;
    const lat = Number(f[iLat]);
    const lon = Number(f[iLon]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    let pts = collected.get(shapeId);
    if (!pts) {
      pts = [];
      collected.set(shapeId, pts);
    }
    pts.push([lon, lat, Number.parseInt(f[iSeq], 10) || 0]);
  }
  const out = new Map();
  for (const [shapeId, pts] of collected) {
    pts.sort((a, b) => a[2] - b[2]); // sort estable de V8: conserva el orden de fichero en empates
    const clean = [];
    for (const [lon, lat] of pts) {
      const p = [round5(lon), round5(lat)];
      const prev = clean[clean.length - 1];
      if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) clean.push(p);
    }
    if (clean.length >= 2) out.set(shapeId, clean);
  }
  return out;
}

/**
 * Corta la polilínea en tramos donde haya un salto > gapM entre puntos
 * consecutivos (huecos del shape original → partes del MultiLineString)
 */
export function splitShapeParts(points, gapM = SHAPES.GAP_SPLIT_M) {
  const parts = [];
  let current = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const d = haversineM(points[i - 1][1], points[i - 1][0], points[i][1], points[i][0]);
    if (d > gapM) {
      if (current.length >= 2) parts.push(current);
      current = [];
    }
    current.push(points[i]);
  }
  if (current.length >= 2) parts.push(current);
  return parts;
}

/**
 * Douglas-Peucker iterativo con proyección equirectangular local (metros)
 */
export function simplifyPoints(points, toleranceM) {
  const n = points.length;
  if (n <= 2) return points.slice();
  const mPerDeg = 111319.49;
  const cosLat0 = Math.cos((points[0][1] * Math.PI) / 180);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = points[i][0] * mPerDeg * cosLat0;
    ys[i] = points[i][1] * mPerDeg;
  }
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop();
    if (e <= s + 1) continue;
    const dx = xs[e] - xs[s];
    const dy = ys[e] - ys[s];
    const len2 = dx * dx + dy * dy;
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = s + 1; i < e; i++) {
      let dist;
      if (len2 === 0) {
        dist = Math.hypot(xs[i] - xs[s], ys[i] - ys[s]);
      } else {
        const t = ((xs[i] - xs[s]) * dx + (ys[i] - ys[s]) * dy) / len2;
        dist = Math.hypot(xs[i] - (xs[s] + t * dx), ys[i] - (ys[s] + t * dy));
      }
      if (dist > maxDist) {
        maxDist = dist;
        maxIdx = i;
      }
    }
    if (maxDist > toleranceM) {
      keep[maxIdx] = 1;
      stack.push([s, maxIdx], [maxIdx, e]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i]);
  return out;
}

function buildRouteShapeDoc(routeId, lineDoc, dirs, toleranceM) {
  const bounds = [180, 90, -180, -90];
  const directions = [];
  let originalPoints = 0;
  let simplifiedPoints = 0;
  const modeDest = modeDestByDirection(lineDoc);
  for (const dir of [0, 1]) {
    const entry = dirs.get(dir);
    if (!entry) continue;
    originalPoints += entry.pts.length;
    const coords = [];
    let distanceM = 0;
    let count = 0;
    for (const part of splitShapeParts(entry.pts)) {
      const simple = simplifyPoints(part, toleranceM);
      if (simple.length < 2) continue;
      coords.push(simple);
      count += simple.length;
      for (let i = 1; i < simple.length; i++) {
        distanceM += haversineM(simple[i - 1][1], simple[i - 1][0], simple[i][1], simple[i][0]);
      }
      for (const [lon, lat] of simple) {
        if (lon < bounds[0]) bounds[0] = lon;
        if (lat < bounds[1]) bounds[1] = lat;
        if (lon > bounds[2]) bounds[2] = lon;
        if (lat > bounds[3]) bounds[3] = lat;
      }
    }
    if (coords.length === 0) continue;
    simplifiedPoints += count;
    // headsign = dest modal por dirección (nombre canónico del widget) con fallback al GTFS
    const headsign =
      modeDest.get(dir) ?? lineDoc.directions.find((d) => d.id === dir)?.headsign ?? lineDoc.name;
    directions.push({
      id: dir,
      headsign,
      shapeId: entry.shapeId,
      distanceM: Math.round(distanceM),
      pointCount: count,
      geometry: { type: 'MultiLineString', coordinates: coords },
    });
  }
  if (directions.length === 0) return null;
  return {
    doc: {
      routeId,
      label: lineDoc.label,
      name: lineDoc.name,
      network: lineDoc.network,
      municipality: lineDoc.municipality,
      ...(lineDoc.color ? { color: lineDoc.color } : {}),
      ...(lineDoc.textColor ? { textColor: lineDoc.textColor } : {}),
      toleranceM,
      bounds,
      directions,
    },
    originalPoints,
    simplifiedPoints,
  };
}

/**
 * Construye los docs de geometría por línea (uno por routeId con shape disponible).
 * Tolerancia adaptativa: empieza en TOLERANCE_START_M y se duplica hasta que el
 * JSON quepa en maxJsonBytes (tope TOLERANCE_MAX_M).
 */
export function buildShapes(feeds, lineDocs, shapeSelection, options = {}) {
  const maxJsonBytes = options.maxJsonBytes ?? SHAPES.MAX_JSON_BYTES;

  const neededByNetwork = new Map();
  const routesByShape = new Map();
  for (const [routeId, byDir] of shapeSelection) {
    const lineDoc = lineDocs.get(routeId);
    if (!lineDoc) continue;
    let needed = neededByNetwork.get(lineDoc.network);
    if (!needed) {
      needed = new Set();
      neededByNetwork.set(lineDoc.network, needed);
    }
    for (const [dir, entry] of byDir) {
      needed.add(entry.shapeId);
      let list = routesByShape.get(entry.shapeId);
      if (!list) {
        list = [];
        routesByShape.set(entry.shapeId, list);
      }
      list.push({ routeId, dir });
    }
  }

  const shapePoints = new Map();
  for (const feed of feeds) {
    const needed = neededByNetwork.get(feed.network);
    const buf = feed.files['shapes.txt'];
    if (!buf || !needed || needed.size === 0) continue;
    for (const [shapeId, pts] of parseShapePoints(buf, needed)) shapePoints.set(shapeId, pts);
  }

  const dirsByRoute = new Map();
  for (const [shapeId, routes] of routesByShape) {
    const pts = shapePoints.get(shapeId);
    if (!pts) continue;
    for (const { routeId, dir } of routes) {
      let dirs = dirsByRoute.get(routeId);
      if (!dirs) {
        dirs = new Map();
        dirsByRoute.set(routeId, dirs);
      }
      dirs.set(dir, { shapeId, pts });
    }
  }

  const docs = new Map();
  const sizes = [];
  let pointsOriginal = 0;
  let pointsSimplified = 0;
  for (const [routeId, dirs] of dirsByRoute) {
    const lineDoc = lineDocs.get(routeId);
    let toleranceM = SHAPES.TOLERANCE_START_M;
    let result = buildRouteShapeDoc(routeId, lineDoc, dirs, toleranceM);
    if (!result) continue;
    let bytes = Buffer.byteLength(JSON.stringify(result.doc));
    while (bytes > maxJsonBytes && toleranceM < SHAPES.TOLERANCE_MAX_M) {
      toleranceM *= 2;
      result = buildRouteShapeDoc(routeId, lineDoc, dirs, toleranceM);
      if (!result) break;
      bytes = Buffer.byteLength(JSON.stringify(result.doc));
    }
    if (!result) continue;
    pointsOriginal += result.originalPoints;
    pointsSimplified += result.simplifiedPoints;
    sizes.push([routeId, bytes]);
    docs.set(routeId, result.doc);
  }

  sizes.sort((a, b) => b[1] - a[1]);
  const stats = {
    routesWithTrips: lineDocs.size,
    routesWithSelection: shapeSelection.size,
    routes: docs.size,
    pointsOriginal,
    pointsSimplified,
    totalBytes: sizes.reduce((acc, [, b]) => acc + b, 0),
    maxBytes: sizes.length > 0 ? sizes[0][1] : 0,
    maxRouteId: sizes.length > 0 ? sizes[0][0] : null,
    worst: sizes.slice(0, 5).map(([id, b]) => `${id} ${kb(b)}`),
  };
  return { docs, stats };
}

export function validateShapes(
  feedsHaveShapesFile,
  shapes,
  prevShapesCount,
  retainedShapesCount = 0,
) {
  const errors = [];
  if (feedsHaveShapesFile && shapes.stats.routes === 0) {
    errors.push('shapes.txt presente en los feeds pero 0 geometrías utilizables');
  }
  // Un shapes.txt degradado/truncado puede dejar pasar el suelo de 0 geometrías y la purga
  // posterior borrar TODA la geometría de producción: suelo relativo a la generación
  // anterior (las geometrías de líneas retenidas no se reescriben pero siguen en el
  // bucket → cuentan para el suelo)
  const effectiveRoutes = shapes.stats.routes + retainedShapesCount;
  if (
    feedsHaveShapesFile &&
    typeof prevShapesCount === 'number' &&
    prevShapesCount >= 50 &&
    effectiveRoutes < Math.floor(prevShapesCount * 0.8)
  ) {
    errors.push(
      `geometrías ${effectiveRoutes} < 80% de la generación anterior (${prevShapesCount}): ¿shapes.txt degradado?`,
    );
  }
  for (const [routeId, doc] of shapes.docs) {
    const size = Buffer.byteLength(JSON.stringify(doc));
    if (size > SHAPES.MAX_JSON_BYTES_HARD) {
      errors.push(`shape ${routeId} excede el límite duro (${(size / 1024) | 0} KB)`);
      break;
    }
  }
  return errors;
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

async function fetchItemMeta(feed) {
  const json = await fetchJson(ARCGIS_ITEM(feed.itemId), 30000);
  return { modified: json.modified ?? null, size: json.size ?? null, name: json.name ?? null };
}

// ---------- NAP (Punto de Acceso Nacional de datos del transporte) ----------
// Cercanías Renfe: dataset 929 con un GTFS-ZIP nacional que se republica a diario. El id
// del fichero cambia en cada publicación: se resuelve vía catálogo y se pide el enlace
// firmado (S3, caduca en 15 min). Autenticación por cabecera ApiKey.

const NAP_API = 'https://nap.transportes.gob.es';

function napApiKey() {
  if (process.env.NAP_API_KEY) return process.env.NAP_API_KEY;
  try {
    const raw = fs.readFileSync('.dev.vars', 'utf8');
    const m = /^NAP_API_KEY=(.+)$/m.exec(raw);
    if (m) return m[1].trim();
  } catch {
    // sin .dev.vars: solo env
  }
  return null;
}

async function napFetchJson(url, apiKey, timeoutMs = 30000) {
  const res = await fetch(url, {
    headers: { ApiKey: apiKey },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`NAP GET ${url} -> HTTP ${res.status}: ${body.slice(0, 200)}`);
  const json = JSON.parse(body);
  if (json.success === false)
    throw new Error(`NAP ${url}: ${json.message ?? 'respuesta sin éxito'}`);
  return json;
}

// Fichero GTFS-ZIP vigente del dataset: el más reciente de los válidos (si ninguno pasa
// la validación del NAP, el último publicado — observable, mejor que caer la run)
async function fetchNapItemMeta(feed, apiKey) {
  const json = await napFetchJson(`${NAP_API}/api/v2/conjunto-dato/${feed.datasetId}`, apiKey);
  const gtfsZips = (json.data?.ficheros ?? []).filter((f) => f.nombreTipoFichero === 'GTFS-ZIP');
  const pool = gtfsZips.filter((f) => f.esValido);
  const candidates = pool.length > 0 ? pool : gtfsZips;
  if (candidates.length === 0)
    throw new Error(`NAP: el dataset ${feed.datasetId} no publica GTFS-ZIP`);
  const latest = candidates.reduce((a, b) =>
    String(b.fechaActualizacion ?? '') > String(a.fechaActualizacion ?? '') ? b : a,
  );
  // el array ficheros no publica nombre de archivo: la fecha de actualización identifica
  // la publicación (cambia a diario) y alimenta el feed_version sintético del feed_info
  const updated = String(latest.fechaActualizacion ?? '');
  return {
    id: latest.id,
    modified: updated || String(latest.id),
    size: latest.tamanio ?? null,
    name: updated ? updated.slice(0, 10).replace(/-/g, '') : null,
  };
}

async function fetchNapZip(feed, dir, apiKey) {
  const meta = await fetchNapItemMeta(feed, apiKey);
  const json = await napFetchJson(`${NAP_API}/api/v2/fichero/${meta.id}/descarga`, apiKey);
  const url = json.data?.enlaceDescarga;
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
    throw new Error(`NAP: enlace de descarga inválido para el fichero ${meta.id}`);
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!res.ok) throw new Error(`Descarga ${feed.network}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10_000 || buf.readUInt32LE(0) !== LFH_SIG) {
    throw new Error(
      `Descarga ${feed.network}: respuesta no es un zip válido (${buf.length} bytes)`,
    );
  }
  const file = path.join(dir, feed.zipName);
  await fsp.writeFile(file, buf);
  return { file, buf };
}

async function fetchZip(feed, dir) {
  const res = await fetch(ARCGIS_DATA(feed.itemId), { signal: AbortSignal.timeout(600000) });
  if (!res.ok) throw new Error(`Descarga ${feed.network}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10_000 || buf.readUInt32LE(0) !== LFH_SIG) {
    throw new Error(
      `Descarga ${feed.network}: respuesta no es un zip válido (${buf.length} bytes)`,
    );
  }
  const file = path.join(dir, feed.zipName);
  await fsp.writeFile(file, buf);
  return { file, buf };
}

async function loadLocalZip(feed, dir) {
  const candidates = [feed.zipName, ...(feed.altZipNames ?? [])];
  for (const name of candidates) {
    try {
      const buf = await fsp.readFile(path.join(dir, name));
      return { file: path.join(dir, name), buf };
    } catch {
      // probar siguiente nombre
    }
  }
  throw new Error(
    `No se encuentra zip local para ${feed.network} en ${dir} (${candidates.join(', ')})`,
  );
}

async function fetchPosteMunicipalities() {
  const map = new Map();
  for (const feed of FEEDS) {
    if (!feed.posteService) continue; // ml/metro: municipio por NN, sin capa Postes
    let offset = 0;
    for (let page = 0; page < LIMITS.MAX_POSTE_PAGES; page++) {
      const url = `${POSTE_QUERY(feed.posteService)}?where=1%3D1&outFields=CODIGOESTACION%2CCODIGOMUNICIPIO&returnGeometry=false&resultOffset=${offset}&resultRecordCount=${feed.postePage}&f=json`;
      const json = await fetchJson(url, 60000);
      const features = json.features ?? [];
      for (const f of features) {
        const code = f.attributes?.CODIGOESTACION;
        const muni = f.attributes?.CODIGOMUNICIPIO;
        if (code && muni && !map.has(code)) map.set(code, muni);
      }
      if (!json.exceededTransferLimit || features.length === 0) break;
      offset += features.length;
    }
  }
  return map;
}

/**
 * Mapa 4_<n>→idnumérica de teleindicadores desde la capa M4_Estaciones: agrupa por
 * CODIGOCTMESTACIONREDMETRO (estación física) y toma el CODIGOEMPRESA de la fila
 * primaria (CODIGOESTACION == CODIGOCTM) — es el único id que el API acepta (verificado:
 * Sol 0112 responde L1+L2+L3; los de filas no primarias —0208/0306— responden vacío).
 * Grupos sin fila primaria quedan sin mapeo (el worker degrada al widget para esos códigos).
 */
export function buildMetroTIMap(features) {
  const groups = new Map();
  for (const f of features) {
    const a = f.attributes ?? {};
    const idest = String(a.IDESTACION ?? '').trim();
    const ctm = String(a.CODIGOCTMESTACIONREDMETRO ?? '').trim();
    const est = String(a.CODIGOESTACION ?? '').trim();
    const empresa = String(a.CODIGOEMPRESA ?? '').trim();
    if (!idest || !ctm || !empresa) continue;
    let g = groups.get(ctm);
    if (!g) {
      g = { primary: null, rows: [] };
      groups.set(ctm, g);
    }
    g.rows.push({ idest, empresa });
    if (est === ctm && g.primary === null) g.primary = empresa;
  }
  const byCode = {};
  let count = 0;
  for (const g of groups.values()) {
    if (g.primary === null) continue;
    const id = Number(g.primary);
    if (!Number.isFinite(id)) continue;
    for (const r of g.rows) {
      byCode[r.idest] = id;
      count++;
    }
  }
  return { count, byCode };
}

async function fetchMetroTIMapRows() {
  const rows = [];
  let offset = 0;
  for (let page = 0; page < METRO_TI.MAX_PAGES; page++) {
    const url = `${POSTE_QUERY(METRO_TI.SERVICE)}?where=1%3D1&outFields=IDESTACION%2CCODIGOESTACION%2CCODIGOCTMESTACIONREDMETRO%2CCODIGOEMPRESA&returnGeometry=false&resultOffset=${offset}&resultRecordCount=${METRO_TI.PAGE}&f=json`;
    const json = await fetchJson(url, 60000);
    const features = json.features ?? [];
    rows.push(...features);
    if (!json.exceededTransferLimit || features.length === 0) break;
    offset += features.length;
  }
  return rows;
}

async function fetchMunicipalityNames() {
  const json = await fetchJson(MUNICIPIOS_URL, 60000);
  const map = new Map();
  for (const row of json.data ?? []) {
    // el dataset CKAN arrastra espacios finales en algunos nombres (p. ej. 'Madrid ')
    const name = String(row.municipio_nombre ?? '').trim();
    if (row.municipio_codigo && name) {
      map.set(row.municipio_codigo, name);
    }
  }
  return map;
}

// ---------- Accesibilidad por parada (GRADOACCESIBILIDAD de las capas *_Estaciones) ----------

function accessGradeOf(raw) {
  const v = String(raw ?? '')
    .trim()
    .toUpperCase();
  return v === 'T' ? 'total' : v === 'P' ? 'partial' : v === 'none' || v === 'N' ? 'none' : null;
}

// minúsculas + sin diacríticos (equivalente del normalizeText del worker; el pipeline no
// importa código del worker)
function accessNorm(name) {
  return String(name ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// tokens de nombre con separadores como espacio, conectores y tipos de vía fuera, y todo
// token de 1 letra (residuos de abreviaturas Nº, Pº, Mª…); la clave ordenada además ignora
// el orden "MATAS, LAS" ↔ "Las Matas"
function accessTokens(name) {
  return accessNorm(name)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 1 && !ACCESS.DROP.has(t));
}

function accessKeyOf(name) {
  return accessTokens(name).sort().join(' ');
}

/**
/**
 * Grado de una estación de cercanías (M5) para nuestro stop r_*: la capa usa códigos
 * propios (5_65), no el stop_id Renfe → join por nombre con guarda de distancia.
 * Tiers: (1) mismo conjunto de tokens (cubre "Madrid-Atocha Cercanías" ↔ "MADRID ATOCHA
 * CERCANÍAS" y los artículos invertidos "MATAS, LAS" ↔ "Las Matas"), (2) un conjunto
 * contenido en el otro (cubre "Madrid-Recoletos" ↔ "RECOLETOS"); en ambos casos candidato
 * ÚNICO dentro del radio. Los alias (ACCESS_M5_ALIASES) casan por código y ganan siempre.
 * Sin match único → null (sin dato, nunca dudoso).
 */
function tokensSubset(small, big) {
  if (small.size === 0) return false;
  for (const t of small) if (!big.has(t)) return false;
  return true;
}

function resolveCercaniasGrade(stop, m5Candidates) {
  const alias = ACCESS_M5_ALIASES[stop.code];
  if (alias) {
    const hit = m5Candidates.find((r) => r.idest === alias);
    if (hit) return hit.grade;
  }
  if (typeof stop.lat !== 'number' || typeof stop.lon !== 'number') return null;
  const near = m5Candidates.filter(
    (r) => haversineM(stop.lat, stop.lon, r.lat, r.lon) <= ACCESS.CERCANIAS_MAX_DIST_M,
  );
  if (near.length === 0) return null;
  const key = accessKeyOf(stop.name);
  const tier1 = key ? near.filter((r) => r.key === key) : [];
  if (tier1.length === 1) return tier1[0].grade;
  const tokens = new Set(accessTokens(stop.name));
  if (tokens.size > 0) {
    const tier2 = near.filter(
      (r) => r.key !== key && (tokensSubset(r.tokens, tokens) || tokensSubset(tokens, r.tokens)),
    );
    if (tier2.length === 1) return tier2[0].grade;
  }
  return null;
}

/**
 * Grado de una parada EMT desde la capa M6 (numeración propia del CRTM, sin campo puente).
 * Tiers con guarda de distancia y regla de UNANIMIDAD (los postes homónimos de la MISMA
 * parada matchean todos y comparten bordillo; grados discrepantes → null, nunca dudoso):
 * 1. igualdad de conjunto de tokens ≤ EMT_MAX_DIST_M (el caso normal);
 * 2. contención en cualquier dirección ≤ EMT_MAX_DIST_M: la EMT renombró paradas con
 *    nombre propio ("Benavente") y la capa conserva el cruce ("ATOCHA-PZA.BENAVENTE");
 * 3. posicional puro ≤ EMT_POSITIONAL_MAX_DIST_M: M6 es un espejo de la red EMT
 *    (distancias poste-a-poste medidas 1-30 m); cubre renombrados sin relación de tokens.
 * kind ∈ ok|far|conflict|miss para los counts observables: far = el nombre existe en la
 * capa pero a más de 150 m (homónimo en otro sitio, lo que el §6 quería evitar).
 */
function resolveEmtGrade(stop, m6Records, m6KeySet) {
  const lat = stop.coordinates.latitude;
  const lon = stop.coordinates.longitude;
  // prefiltro bbox (~150 m en grados) antes del haversine: 4.9k paradas × 5k registros
  const near = [];
  for (const r of m6Records) {
    if (Math.abs(r.lat - lat) > 0.002 || Math.abs(r.lon - lon) > 0.003) continue;
    if (haversineM(lat, lon, r.lat, r.lon) <= ACCESS.EMT_MAX_DIST_M) near.push(r);
  }
  const tokens = new Set(accessTokens(stop.name));
  const key = tokens.size > 0 ? [...tokens].sort().join(' ') : '';
  let tier = 'equality';
  let candidates = key ? near.filter((r) => r.key === key) : [];
  if (candidates.length === 0 && tokens.size > 0) {
    candidates = near.filter(
      (r) => r.key !== key && (tokensSubset(r.tokens, tokens) || tokensSubset(tokens, r.tokens)),
    );
    tier = 'containment';
  }
  if (candidates.length === 0) {
    candidates = near.filter(
      (r) => haversineM(lat, lon, r.lat, r.lon) <= ACCESS.EMT_POSITIONAL_MAX_DIST_M,
    );
    tier = 'positional';
  }
  if (candidates.length === 0) {
    return { grade: null, kind: key && m6KeySet.has(key) ? 'far' : 'miss', tier: null };
  }
  const grade = candidates[0].grade;
  for (const r of candidates) {
    if (r.grade !== grade) return { grade: null, kind: 'conflict', tier: null };
  }
  return { grade, kind: 'ok', tier };
}

/**
 * Artefacto crtm:accessibility: { asOf, byCode (códigos CRTM), emtByStopId (stopIds EMT) }.
 * Puro: recibe las 6 capas ya descargadas, los stops CRTM DEFINITIVOS (con reinyecciones
 * de applyRetention) y el stops:all EMT (o null → bloque EMT vacío).
 * asOf = FECHAACTUAL más antiguo de las capas (YYYY-MM-DD): el snapshot se publica por
 * lotes y la UI lo muestra como "según el CRTM, <fecha>".
 */
export function buildAccessibilityMap(layers, crtStops, emtStops) {
  const layerCounts = {};
  const dates = new Set();
  const collectDates = (rows) => {
    for (const f of rows) {
      const d = String(f.attributes?.FECHAACTUAL ?? '').trim();
      if (/^\d{8}$/.test(d)) dates.add(d);
    }
  };

  // Metro/ML: IDESTACION = nuestro código (4_12 Sol, 10_1 Pinar; verificado igual que el
  // mapa de teleindicadores)
  const byId = new Map();
  for (const [layer, prefix] of [
    ['m4', /^4_/],
    ['m10', /^10_/],
  ]) {
    layerCounts[layer] = (layers[layer] ?? []).length;
    collectDates(layers[layer] ?? []);
    for (const f of layers[layer] ?? []) {
      const a = f.attributes ?? {};
      const code = String(a.IDESTACION ?? '').trim();
      const grade = accessGradeOf(a.GRADOACCESIBILIDAD);
      if (code && prefix.test(code) && grade) byId.set(code, grade);
    }
  }

  // Bus interurbano+urbano: CODIGOESTACION = nuestro stop_code sin padding ('740',
  // '08257' verificados); M8 y M9 se fusionan y un código con grados discrepantes entre
  // capas queda SIN dato (nunca dudoso)
  const busByCode = new Map();
  const busConflicted = new Set();
  for (const layer of ['m8', 'm9']) {
    layerCounts[layer] = (layers[layer] ?? []).length;
    collectDates(layers[layer] ?? []);
    for (const f of layers[layer] ?? []) {
      const a = f.attributes ?? {};
      const code = String(a.CODIGOESTACION ?? '').trim();
      const grade = accessGradeOf(a.GRADOACCESIBILIDAD);
      if (!code || !grade || busConflicted.has(code)) continue;
      if (busByCode.has(code)) {
        if (busByCode.get(code) !== grade) {
          busByCode.delete(code);
          busConflicted.add(code);
        }
      } else {
        busByCode.set(code, grade);
      }
    }
  }

  // Cercanías: candidatos M5 con grado válido y geometría (join por nombre+distancia)
  layerCounts.m5 = (layers.m5 ?? []).length;
  collectDates(layers.m5 ?? []);
  const m5Candidates = [];
  for (const f of layers.m5 ?? []) {
    const a = f.attributes ?? {};
    const grade = accessGradeOf(a.GRADOACCESIBILIDAD);
    const lat = Number(f.geometry?.y);
    const lon = Number(f.geometry?.x);
    if (!grade || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    m5Candidates.push({
      idest: String(a.IDESTACION ?? '').trim(),
      key: accessKeyOf(a.DENOMINACION),
      tokens: new Set(accessTokens(a.DENOMINACION)),
      grade,
      lat,
      lon,
    });
  }

  const byCode = {};
  const cercaniasMisses = [];
  for (const stop of crtStops) {
    let grade = null;
    if (/^r_/.test(stop.code)) {
      grade = resolveCercaniasGrade(stop, m5Candidates);
      if (grade === null) cercaniasMisses.push(`${stop.code} ${stop.name}`);
    } else if (/^4_/.test(stop.code) || /^10_/.test(stop.code)) {
      grade = byId.get(stop.code) ?? null;
    } else {
      grade = busByCode.get(stop.code) ?? null;
    }
    if (grade) byCode[stop.code] = grade;
  }

  // EMT: registros de la capa con grado válido y geometría + set de claves para detectar
  // el caso far (el nombre existe en la capa pero a >150 m: homónimo en otro sitio)
  layerCounts.m6 = (layers.m6 ?? []).length;
  collectDates(layers.m6 ?? []);
  const m6Records = [];
  const m6KeySet = new Set();
  for (const f of layers.m6 ?? []) {
    const a = f.attributes ?? {};
    const grade = accessGradeOf(a.GRADOACCESIBILIDAD);
    const lat = Number(f.geometry?.y);
    const lon = Number(f.geometry?.x);
    if (!grade || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const key = accessKeyOf(a.DENOMINACION);
    m6KeySet.add(key);
    m6Records.push({ key, tokens: new Set(accessTokens(a.DENOMINACION)), grade, lat, lon });
  }

  const emtByStopId = {};
  const emt = {
    resolved: 0,
    far: 0,
    conflict: 0,
    miss: 0,
    tiers: { equality: 0, containment: 0, positional: 0 },
  };
  if (Array.isArray(emtStops)) {
    for (const stop of emtStops) {
      const lat = Number(stop?.coordinates?.latitude);
      const lon = Number(stop?.coordinates?.longitude);
      if (!stop?.stopId || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const r = resolveEmtGrade(
        { name: stop.name, coordinates: { latitude: lat, longitude: lon } },
        m6Records,
        m6KeySet,
      );
      if (r.kind === 'ok' && r.grade) {
        emtByStopId[String(stop.stopId)] = r.grade;
        emt.resolved++;
        if (r.tier) emt.tiers[r.tier]++;
      } else emt[r.kind]++;
    }
  }

  const asOf =
    dates.size > 0 ? [...dates].sort()[0].replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null;

  return {
    asOf,
    byCode,
    emtByStopId,
    counts: {
      layers: layerCounts,
      byCode: Object.keys(byCode).length,
      // misses de cercanías con nombre, para iterar ACCESS_M5_ALIASES con datos reales
      cercaniasMisses: cercaniasMisses.slice(0, 20),
      emt,
    },
  };
}

// Suelos del resultado construido: un join roto de forma sistemática (nombre renombrado en
// masa, cambio de convención de la capa) NO debe publicarse — dejaría en null paradas que
// ya tenían grado. Se conserva el artefacto previo (patrón ti-map) y el motivo viaja en meta
const ACCESS_MIN_RESOLVED = {
  CERCANIAS: 60,
  EMT: 3000,
  BYCODE_RATIO: 0.85,
};

export function accessibilityFloorErrors(built, crtStopCount) {
  const errors = [];
  const byCodeMin = Math.floor(crtStopCount * ACCESS_MIN_RESOLVED.BYCODE_RATIO);
  if (crtStopCount > 0 && built.counts.byCode < byCodeMin) {
    errors.push(
      `byCode ${built.counts.byCode} < ${byCodeMin} (${built.counts.cercaniasMisses.length} misses de cercanías)`,
    );
  }
  const cercaniasTotal = Object.keys(built.byCode).filter((c) => /^r_/.test(c)).length;
  if (cercaniasTotal < ACCESS_MIN_RESOLVED.CERCANIAS) {
    errors.push(
      `cercanías resueltas ${cercaniasTotal} < ${ACCESS_MIN_RESOLVED.CERCANIAS} (${built.counts.cercaniasMisses.slice(0, 5).join('; ')})`,
    );
  }
  if (built.counts.emt.resolved < ACCESS_MIN_RESOLVED.EMT) {
    errors.push(
      `EMT resueltas ${built.counts.emt.resolved} < ${ACCESS_MIN_RESOLVED.EMT} (miss ${built.counts.emt.miss}, lejos ${built.counts.emt.far}, conflicto ${built.counts.emt.conflict})`,
    );
  }
  return errors;
}

async function fetchAccessibilityRows(service, withGeometry) {
  const rows = [];
  let offset = 0;
  const outFields = 'IDESTACION%2CCODIGOESTACION%2CDENOMINACION%2CGRADOACCESIBILIDAD%2CFECHAACTUAL';
  for (let page = 0; page < ACCESS.MAX_PAGES; page++) {
    const url =
      `${POSTE_QUERY(service)}?where=1%3D1&outFields=${outFields}` +
      `&returnGeometry=${withGeometry ? 'true' : 'false'}${withGeometry ? '&outSR=4326' : ''}` +
      `&resultOffset=${offset}&resultRecordCount=${ACCESS.PAGE}&f=json`;
    const json = await fetchJson(url, 60000);
    const features = json.features ?? [];
    rows.push(...features);
    if (!json.exceededTransferLimit || features.length === 0) break;
    offset += features.length;
  }
  return rows;
}

// Pull de las 6 capas *_Estaciones; lanza si una capa falla o queda bajo su suelo (el
// llamador conserva el artefacto previo)
async function fetchAccessibilityLayers() {
  const spec = {
    m4: { service: 'M4_Red/FeatureServer/0', geo: false },
    m5: { service: 'M5_Red/FeatureServer/0', geo: true },
    m6: { service: 'M6_Red/FeatureServer/0', geo: true },
    m8: { service: 'M8_Red/FeatureServer/0', geo: false },
    m9: { service: 'M9_Red/FeatureServer/0', geo: false },
    m10: { service: 'M10_Red/FeatureServer/0', geo: false },
  };
  const layers = {};
  for (const [key, s] of Object.entries(spec)) {
    const rows = await fetchAccessibilityRows(s.service, s.geo);
    if (rows.length < ACCESS.MIN[key]) {
      throw new Error(`capa ${key} con ${rows.length} registros < mínimo ${ACCESS.MIN[key]}`);
    }
    layers[key] = rows;
  }
  return layers;
}

export function readWranglerConfig() {
  const toml = fs.readFileSync('wrangler.toml', 'utf8');
  const accountId = /^account_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  const nsMatch =
    /kv_namespaces\s*=\s*\[[\s\S]*?binding\s*=\s*"EMT_CACHE"[\s\S]*?id\s*=\s*"([^"]+)"/m.exec(toml);
  if (!accountId || !nsMatch)
    throw new Error('No se pudo leer account_id o namespace EMT_CACHE de wrangler.toml');
  const r2Match =
    /r2_buckets\s*=\s*\[[\s\S]*?binding\s*=\s*"CRTM_SHAPES"[\s\S]*?bucket_name\s*=\s*"([^"]+)"/m.exec(
      toml,
    );
  return { accountId, namespaceId: nsMatch[1], r2Bucket: r2Match?.[1] ?? null };
}

export function kvValueUrl(cfg, key) {
  return `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/storage/kv/namespaces/${cfg.namespaceId}/values/${encodeURIComponent(key)}`;
}

export async function cfFetch(_cfg, token, url, init) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(init?.timeout ?? 60000),
  });
  const body = await res.text();
  if (!res.ok && res.status !== 404) {
    throw Object.assign(
      new Error(`KV ${init?.method ?? 'GET'} ${url} -> HTTP ${res.status}: ${body.slice(0, 300)}`),
      { status: res.status },
    );
  }
  return { status: res.status, body };
}

// La REST de KV/R2 sufre 5xx transitorios (p. ej. error interno 10001 observado en un PUT
// de R2 el 2026-08-31, ~480 writes/run); los writes del pipeline son idempotentes →
// reintentar con backoff antes de tumbar la run diaria completa
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export async function withRetries(op, label, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      const transient = error instanceof TypeError || RETRYABLE_STATUS.has(error?.status);
      if (attempt >= attempts || !transient) throw error;
      console.warn(`${label}: error transitorio (intento ${attempt}/${attempts}), reintentando...`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

async function kvGet(cfg, token, key) {
  const { status, body } = await cfFetch(cfg, token, kvValueUrl(cfg, key), {});
  if (status === 404) return null;
  return body;
}

async function kvPut(cfg, token, key, value) {
  const bytes = Buffer.byteLength(value);
  if (bytes > LIMITS.MAX_VALUE_BYTES) {
    throw new Error(`${key} excede el límite de tamaño (${(bytes / 1048576).toFixed(1)} MB)`);
  }
  const { body } = await withRetries(
    () => cfFetch(cfg, token, kvValueUrl(cfg, key), { method: 'PUT', body: value }),
    `KV PUT ${key}`,
  );
  const json = JSON.parse(body);
  if (!json.success) throw new Error(`KV PUT ${key} rechazado: ${body.slice(0, 300)}`);
  return bytes;
}

async function kvListLineKeys(cfg, token) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/storage/kv/namespaces/${cfg.namespaceId}/keys`;
  const keys = [];
  let cursor = '';
  for (;;) {
    const url = `${base}?prefix=${encodeURIComponent(KV_KEYS.LINE_PREFIX)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { body } = await cfFetch(cfg, token, url, {});
    const json = JSON.parse(body);
    if (!json.success) throw new Error(`KV list rechazado: ${body.slice(0, 300)}`);
    for (const k of json.result ?? []) keys.push(k.name);
    cursor = json.result_info?.cursor;
    if (!cursor) break;
  }
  return keys;
}

async function kvDelete(cfg, token, key) {
  const { body } = await withRetries(
    () => cfFetch(cfg, token, kvValueUrl(cfg, key), { method: 'DELETE' }),
    `KV DELETE ${key}`,
  );
  const json = JSON.parse(body);
  if (!json.success) throw new Error(`KV DELETE ${key} rechazado: ${body.slice(0, 300)}`);
}

// ---------- R2 (REST de Cloudflare, mismo token que KV; requiere "Workers R2 Storage: Edit") ----------

function r2ObjectUrl(cfg, key) {
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/r2/buckets/${cfg.r2Bucket}/objects/${path}`;
}

function r2Hint(status, body) {
  if (status === 401 || status === 403) {
    return ` (HTTP ${status}: ¿tiene el token permiso "Workers R2 Storage: Edit"? Respuesta: ${body.slice(0, 200)})`;
  }
  return ` (HTTP ${status}: ${body.slice(0, 200)})`;
}

async function r2Put(cfg, token, key, value) {
  const body = await withRetries(async () => {
    const res = await fetch(r2ObjectUrl(cfg, key), {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: value,
      signal: AbortSignal.timeout(120000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error(`R2 PUT ${key}${r2Hint(res.status, text)}`), {
        status: res.status,
      });
    }
    return text;
  }, `R2 PUT ${key}`);
  const json = JSON.parse(body);
  if (!json.success) throw new Error(`R2 PUT ${key} rechazado: ${body.slice(0, 300)}`);
  return Buffer.byteLength(value);
}

async function r2ListKeys(cfg, token, prefix) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/r2/buckets/${cfg.r2Bucket}/objects`;
  const keys = [];
  let cursor = '';
  for (;;) {
    const url = `${base}?prefix=${encodeURIComponent(prefix)}&per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`R2 LIST ${prefix}${r2Hint(res.status, body)}`);
    const json = JSON.parse(body);
    if (!json.success) throw new Error(`R2 LIST ${prefix} rechazado: ${body.slice(0, 300)}`);
    const page = json.result ?? [];
    for (const item of page) keys.push(typeof item === 'string' ? item : item.key);
    cursor = json.result_info?.cursor ?? '';
    if (!cursor || page.length === 0) break;
  }
  return keys;
}

async function r2Delete(cfg, token, key) {
  await withRetries(async () => {
    const res = await fetch(r2ObjectUrl(cfg, key), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    if (!res.ok && res.status !== 404) {
      throw Object.assign(new Error(`R2 DELETE ${key}${r2Hint(res.status, text)}`), {
        status: res.status,
      });
    }
    return text;
  }, `R2 DELETE ${key}`);
}

function mb(bytes) {
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

// ---------- Main ----------

function parseArgs(argv) {
  const args = argv.slice(2);
  const dirIdx = args.indexOf('--dir');
  return {
    dryRun: args.includes('--dry-run'),
    force: args.includes('--force'),
    skipDownload: args.includes('--skip-download'),
    skipShapes: args.includes('--skip-shapes'),
    dir: dirIdx !== -1 ? args[dirIdx + 1] : path.join(os.tmpdir(), 'crtm-ingest'),
  };
}

// Metadata/descarga de un feed: reintenta errores transitorios (un blip de red no debe
// degradar la run a retención de feed); los duros (403/404) fallan rápido tras 2
// reintentos baratos y el feed se declara no disponible → retención a nivel de feed
async function withFeedRetries(label, op, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(`${label}: fallo (intento ${attempt}/${attempts}), reintentando...`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

export async function main(argv = process.argv) {
  const opts = parseArgs(argv);
  const started = Date.now();
  console.log(`== CRTM ingest (${opts.dryRun ? 'dry-run' : 'escritura'}) ==`);
  const cfg = readWranglerConfig();
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!opts.dryRun && !token) {
    throw new Error(
      'Falta CLOUDFLARE_API_TOKEN (requerido para leer/escribir KV salvo en --dry-run)',
    );
  }

  const itemMetas = {};
  // red -> motivo del fallo (item retirado con 403, dataset muerto, red...): la run NO se
  // tumba — esa red se conserva de la última publicación (carryUnavailableFeed) y el
  // resto se refresca con normalidad
  const unavailable = {};
  const napKey = napApiKey();
  for (const feed of FEEDS) {
    try {
      if (feed.source === 'nap') {
        if (!napKey) {
          if (opts.dryRun && opts.skipDownload) {
            itemMetas[feed.network] = { id: null, modified: null, size: null, name: null };
            console.warn(
              'AVISO: sin NAP_API_KEY; dry-run local sin meta del NAP (short-circuit no verificable).',
            );
            continue;
          }
          throw new Error('Falta NAP_API_KEY (env o .dev.vars) para el feed ' + feed.network);
        }
        itemMetas[feed.network] = await withFeedRetries(`feed ${feed.network}`, () =>
          fetchNapItemMeta(feed, napKey),
        );
        console.log(
          `nap ${feed.network}: fichero=${itemMetas[feed.network].id} actualizado=${itemMetas[feed.network].modified} tamaño=${mb(itemMetas[feed.network].size ?? 0)}`,
        );
      } else {
        itemMetas[feed.network] = await withFeedRetries(`feed ${feed.network}`, () =>
          fetchItemMeta(feed),
        );
        console.log(
          `item ${feed.network}: modified=${itemMetas[feed.network].modified} size=${mb(itemMetas[feed.network].size ?? 0)}`,
        );
      }
    } catch (error) {
      // fallo de FUENTE (metadata): p. ej. el item de ArcGIS del metro retirado con 403
      // el 2026-12-17. El feed queda como no disponible y la run continúa con el resto
      unavailable[feed.network] = String(error?.message ?? error);
      itemMetas[feed.network] = { id: null, modified: null, size: null, name: null };
      console.warn(
        `::warning::feed ${feed.network} no disponible (${unavailable[feed.network]}); se conservarán sus artefactos de la última publicación`,
      );
    }
  }

  let prevMeta = null;
  let prevShapesCount = null;
  let prevFeedVersions = {};
  if (!opts.dryRun) {
    const metaRaw = await kvGet(cfg, token, KV_KEYS.META);
    if (metaRaw) {
      prevMeta = JSON.parse(metaRaw);
      prevShapesCount = typeof prevMeta.shapes?.count === 'number' ? prevMeta.shapes.count : null;
      // versiones del feed de la run anterior: fechan los docs retenidos (de qué
      // publicación son los horarios que se conservan)
      prevFeedVersions = Object.fromEntries(
        FEEDS.map((f) => [f.network, prevMeta.versions?.[f.network]?.feedVersions?.[0] ?? null]),
      );
      if (!opts.force) {
        const unchanged = FEEDS.every((f) => {
          // feed caído esta run: forzar refresco para grabar el estado (unavailable en
          // crtm:meta + docs marcados retained) aunque el resto no haya cambiado
          if (unavailable[f.network]) return false;
          const prev = prevMeta.versions?.[f.network];
          // volvió de una caída: refrescar aunque el modified coincida, para
          // regenerar docs frescos y retirar la marca unavailable
          if (prev?.unavailable) return false;
          return prev?.itemModified === itemMetas[f.network].modified;
        });
        if (unchanged) {
          console.log('Sin cambios en los feeds desde el último refresco; no se escribe nada.');
          return;
        }
      }
    }
  }
  const prevVersions = prevMeta?.versions ?? {};

  await fsp.mkdir(opts.dir, { recursive: true });
  const zips = {};
  for (const feed of FEEDS) {
    // ya declarado no disponible en la fase de metadata: no hay nada que descargar
    if (unavailable[feed.network]) continue;
    try {
      const zip = opts.skipDownload
        ? await loadLocalZip(feed, opts.dir)
        : feed.source === 'nap'
          ? await withFeedRetries(`descarga ${feed.network}`, () =>
              fetchNapZip(feed, opts.dir, napKey),
            )
          : await withFeedRetries(`descarga ${feed.network}`, () => fetchZip(feed, opts.dir));
      zips[feed.network] = zip;
      console.log(`zip ${feed.network}: ${mb(zip.buf.length)} (${zip.file})`);
    } catch (error) {
      unavailable[feed.network] = String(error?.message ?? error);
      console.warn(
        `::warning::descarga ${feed.network} fallida (${unavailable[feed.network]}); se conservan sus artefactos de la última publicación`,
      );
    }
  }
  const unavailableNetworks = FEEDS.map((f) => f.network).filter((n) => unavailable[n]);
  if (unavailableNetworks.length > 0) {
    console.warn(
      `::warning::feeds no disponibles: ${unavailableNetworks.join(', ')} → retención a nivel de feed (líneas/paradas/geometría de la última publicación, horarios marcados)`,
    );
  }

  console.log('Postes (municipios por código de estación) + nombres de municipios...');
  const posteMuni = await fetchPosteMunicipalities();
  const muniNames = await fetchMunicipalityNames();
  const munisByStopCode = new Map();
  for (const [code, muniCode] of posteMuni) {
    const name = muniNames.get(muniCode);
    if (name) munisByStopCode.set(code, name);
  }
  console.log(
    `postes: ${posteMuni.size} códigos; municipios: ${muniNames.size}; joins resueltos: ${munisByStopCode.size}`,
  );

  // Mapa de teleindicadores de metro (capa M4_Estaciones → 4_<n>→idnumérica de la API
  // oficial de Metro, la fuente de la app): auxiliar del arrivals 4_*. Su fallo NO tumba
  // la run — el worker degrada al widget del CRTM y se conserva el mapa previo en KV
  let metroTIMap = null;
  try {
    console.log('Capa M4_Estaciones (mapa de teleindicadores de Metro)...');
    const tiRows = await fetchMetroTIMapRows();
    const built = buildMetroTIMap(tiRows);
    if (built.count < METRO_TI.MIN_ENTRIES) {
      console.warn(
        `AVISO: mapa de teleindicadores con ${built.count} entradas < mínimo ${METRO_TI.MIN_ENTRIES} → no se escribe`,
      );
    } else {
      metroTIMap = { generatedAt: new Date().toISOString(), ...built };
      console.log(`mapa teleindicadores: ${built.count} códigos mapeados`);
    }
  } catch (error) {
    console.warn(
      `AVISO: capa M4_Estaciones no disponible (${error?.message ?? error}); se conserva el mapa previo`,
    );
  }

  // Grado de accesibilidad por parada (§6): pull de las 6 capas *_Estaciones del mismo
  // ArcGIS. Su fallo NO tumba la run — se conserva el artefacto crtm:accessibility previo
  // (patrón ti-map). El join EMT necesita el stops:all de la familia EMT (lo escribe el
  // worker, no este pipeline): lectura read-only por KV REST; sin token o sin artefacto,
  // el bloque EMT queda vacío y se rellena en la siguiente run con token
  let accessLayers = null;
  try {
    console.log('Capas *_Estaciones (grado de accesibilidad T/P/N)...');
    accessLayers = await fetchAccessibilityLayers();
    console.log(
      `accesibilidad: capas ${Object.entries(accessLayers)
        .map(([k, rows]) => `${k}=${rows.length}`)
        .join(' ')}`,
    );
  } catch (error) {
    console.warn(
      `AVISO: capas de accesibilidad no disponibles (${error?.message ?? error}); se conserva el artefacto previo`,
    );
  }
  let emtStopsForAccess = null;
  if (accessLayers) {
    if (token) {
      const raw = await kvGet(cfg, token, EMT_STOPS_ALL_KEY);
      if (!raw) {
        console.warn('AVISO: stops:all EMT aún no cacheado; accesibilidad EMT vacía esta run');
      } else {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) emtStopsForAccess = parsed;
        } catch {
          console.warn('AVISO: stops:all EMT ilegible; accesibilidad EMT vacía esta run');
        }
      }
    } else {
      console.warn('Sin token: join de accesibilidad EMT omitido (se hará en la run real)');
    }
  }

  const feeds = [];
  const staleCalendarEnd = {};
  const todayYmd = madridTodayYmd();
  let cercaniasGrouping = null;
  for (const feedDef of FEEDS) {
    if (!zips[feedDef.network]) continue; // feed no disponible: sin zip no hay nada que parsear
    console.log(`Parseando GTFS ${feedDef.network}...`);
    let files = extractGtfsFiles(zips[feedDef.network].buf);
    if (feedDef.destFromTripTerminal) {
      const norm = normalizeCercaniasFiles(files, {
        routeIdPrefix: feedDef.routeIdPrefix,
        version: itemMetas[feedDef.network]?.name,
      });
      files = norm.files;
      cercaniasGrouping = norm.stats;
      console.log(
        `cercanías: ${norm.stats.routesRaw} rutas ${feedDef.routeIdPrefix}* → ${norm.stats.lines} líneas; trips ${norm.stats.trips}` +
          ` (sin horarios: ${norm.stats.tripsWithoutTimes}); stop_times ${norm.stats.stopTimeRowsKept.toLocaleString('es')} de ${norm.stats.stopTimeRowsTotal.toLocaleString('es')} filas`,
      );
    }
    if (feedIsStale(files, todayYmd, feedDef.freshnessMarginDays)) {
      staleCalendarEnd[feedDef.network] = feedCalendarEnd(files);
      console.warn(
        `AVISO: feed ${feedDef.network} con calendario hasta ${staleCalendarEnd[feedDef.network] ?? 'sin fechas'} < ${ymdPlusDays(todayYmd, feedDef.freshnessMarginDays ?? FRESHNESS_MARGIN_DAYS)} → modo catálogo: se escriben líneas/paradas/geometría SIN horarios`,
      );
    }
    feeds.push({ ...feedDef, files });
  }
  const staleNetworks = Object.keys(staleCalendarEnd);
  if (staleNetworks.length > 0) {
    console.warn(
      `Feeds en modo catálogo (sin horarios): ${staleNetworks.join(', ')} (la run continúa)`,
    );
  }

  // Retención: rutas declaradas en routes.txt sin filas en trips.txt (la señal de la
  // regresión del feed — p. ej. v20261205 de ArcGIS) → leer sus docs previos de KV ANTES
  // de construir, para que buildArtifacts+applyRetention los conserve si siguen sin trips
  const retentionCandidates = new Set();
  for (const feed of feeds) {
    const declared = new Set(parseGtfsTable(feed.files['routes.txt']).map((r) => r.route_id));
    const withTrips = new Set(parseGtfsTable(feed.files['trips.txt']).map((r) => r.route_id));
    for (const routeId of declared) {
      if (!withTrips.has(routeId)) retentionCandidates.add(routeId);
    }
  }
  const prevDocs = new Map();
  let prevStops = [];
  if (retentionCandidates.size > 0) {
    console.log(
      `Retención: ${retentionCandidates.size} ruta(s) declaradas sin trips en el feed (${[...retentionCandidates].slice(0, 12).join(', ')}${retentionCandidates.size > 12 ? '…' : ''})`,
    );
    if (token) {
      for (const routeId of retentionCandidates) {
        const raw = await kvGet(cfg, token, `${KV_KEYS.LINE_PREFIX}${routeId}`);
        if (!raw) continue;
        try {
          const doc = JSON.parse(raw);
          if (doc?.routeId === routeId) prevDocs.set(routeId, doc);
        } catch {
          // doc ilegible: se tratará como ausente
        }
      }
      if (prevDocs.size > 0) {
        const stopsRaw = await kvGet(cfg, token, KV_KEYS.STOPS_ALL);
        if (stopsRaw) {
          try {
            const parsed = JSON.parse(stopsRaw);
            if (Array.isArray(parsed)) prevStops = parsed;
          } catch {
            // stops previos ilegibles: sin reinyección de paradas
          }
        }
      }
      console.log(
        `Docs previos recuperados de KV: ${prevDocs.size} de ${retentionCandidates.size}`,
      );
    } else {
      console.warn('Sin token: retención sin docs previos (rutas sin trips → catálogo).');
    }
  }

  // Retención a NIVEL DE FEED: sin fuente no hay routes.txt que declare el universo de la
  // red → se toma del lines:all previo de KV (label/routeId/name/color por línea) y se
  // recuperan sus docs de KV para conservarlos (carryUnavailableFeed, después de
  // buildArtifacts/applyRetention)
  let prevLinesAll = [];
  if (unavailableNetworks.length > 0) {
    if (token) {
      const linesRaw = await kvGet(cfg, token, KV_KEYS.LINES_ALL);
      try {
        const parsed = linesRaw ? JSON.parse(linesRaw) : null;
        prevLinesAll = Array.isArray(parsed?.lines) ? parsed.lines : [];
      } catch {
        prevLinesAll = [];
      }
      if (prevLinesAll.length === 0) {
        console.warn(
          'AVISO: lines:all previo ausente/ilegible; las redes no disponibles no aparecerán esta run',
        );
      }
      const feedRoutes = prevLinesAll
        .filter((l) => unavailableNetworks.includes(l.network))
        .map((l) => l.routeId);
      let recovered = 0;
      for (const routeId of feedRoutes) {
        if (prevDocs.has(routeId)) continue;
        const raw = await kvGet(cfg, token, `${KV_KEYS.LINE_PREFIX}${routeId}`);
        if (!raw) continue;
        try {
          const doc = JSON.parse(raw);
          if (doc?.routeId === routeId) {
            prevDocs.set(routeId, doc);
            recovered++;
          }
        } catch {
          // doc ilegible: se tratará como ausente (catálogo feed-unavailable)
        }
      }
      console.log(
        `Retención de feed: ${feedRoutes.length} línea(s) de ${unavailableNetworks.join(', ')} en el lines:all previo, ${recovered} docs recuperados de KV`,
      );
      if (prevStops.length === 0 && prevDocs.size > 0) {
        const stopsRaw = await kvGet(cfg, token, KV_KEYS.STOPS_ALL);
        if (stopsRaw) {
          try {
            const parsed = JSON.parse(stopsRaw);
            if (Array.isArray(parsed)) prevStops = parsed;
          } catch {
            // stops previos ilegibles: sin reinyección de paradas
          }
        }
      }
    } else {
      console.warn(
        'Sin token: feeds no disponibles sin artefactos previos (esas redes no aparecerán esta run).',
      );
    }
  }

  console.log('Construyendo artefactos (stops/lines/horarios por línea)...');
  const artifacts = buildArtifacts(feeds, munisByStopCode, {
    catalogNetworks: new Set(staleNetworks),
  });
  applyRetention(artifacts, {
    docs: prevDocs,
    stops: prevStops,
    feedVersionByNetwork: prevFeedVersions,
  });
  // Redes con fuente caída: conservar su universo de la última publicación (docs
  // marcados retained / catálogo verbatim / catálogo feed-unavailable según lo que haya)
  for (const network of unavailableNetworks) {
    const feedCarry = carryUnavailableFeed(artifacts, network, {
      lines: prevLinesAll,
      docs: prevDocs,
      stops: prevStops,
      feedVersionByNetwork: prevFeedVersions,
    });
    console.log(
      `Retención de feed ${network}: ${feedCarry.carried.length} doc(s) con horario de la última publicación (retained)` +
        `${feedCarry.catalogCarried.length > 0 ? `, ${feedCarry.catalogCarried.length} de catálogo conservados verbatim` : ''}` +
        `${feedCarry.noSchedule.length > 0 ? `, ${feedCarry.noSchedule.length} sin doc previo → catálogo feed-unavailable` : ''}`,
    );
  }
  if (unavailableNetworks.length > 0) artifacts.counts.unavailableFeeds = unavailableNetworks;
  const c = artifacts.counts;
  if (cercaniasGrouping) c.cercaniasGrouping = cercaniasGrouping;
  if (c.retention && (c.retention.carried.length > 0 || c.retention.noSchedule.length > 0)) {
    const carried = c.retention.carried;
    const list = (arr) => arr.slice(0, 12).join(', ') + (arr.length > 12 ? '…' : '');
    console.log(
      `Retención aplicada: ${carried.length} línea(s) conservan su horario anterior${carried.length > 0 ? ` (${list(carried)})` : ''}; ${c.retention.noSchedule.length} sin datos previos → catálogo${c.retention.noSchedule.length > 0 ? ` (${list(c.retention.noSchedule)})` : ''}`,
    );
  }
  const routesSummary = Object.entries(c.routes)
    .map(([net, n]) => `${n} ${net}`)
    .join(' + ');
  console.log(
    `paradas: ${c.stopsKept} referenciadas (de ${c.stopsRaw}); municipio: ${(c.muniCoverage * 100).toFixed(1)}%${c.nnMuni.total > 0 ? ` (NN ml/metro: ${c.nnMuni.resolved}/${c.nnMuni.total})` : ''} | rutas: ${routesSummary} (${c.routesWithoutService} sin servicio) | trips: ${c.trips} | stop_times: ${c.stopTimeRows} | orphans: ${c.orphan.stopRefs}/${c.orphan.routeRefs}/${c.orphan.serviceRefs}`,
  );

  // Accesibilidad: el join M5 (cercanías) se hace sobre los stops DEFINITIVOS (con las
  // reinyecciones de applyRetention) y el M6 sobre el stops:all EMT leído antes. Suelos
  // del resultado: si un join pierde de forma sistemática, se conserva el artefacto previo
  // (patrón ti-map) y el motivo viaja en counts.accessibility para observarlo
  let accessibility = null;
  if (accessLayers) {
    const built = buildAccessibilityMap(accessLayers, artifacts.stops, emtStopsForAccess);
    const emtT = built.counts.emt;
    console.log(
      `accesibilidad: ${built.counts.byCode}/${artifacts.stops.length} paradas CRTM con grado (cercanías sin casar: ${built.counts.cercaniasMisses.length}), EMT ${emtT.resolved} resueltas (igualdad ${emtT.tiers.equality} / contención ${emtT.tiers.containment} / posicional ${emtT.tiers.positional}) / ${emtT.miss} sin nombre / ${emtT.far} homónimas lejos / ${emtT.conflict} en conflicto, asOf ${built.asOf}`,
    );
    if (built.counts.cercaniasMisses.length > 0) {
      console.log(`  misses cercanías: ${built.counts.cercaniasMisses.join(' | ')}`);
    }
    const floorErrors = accessibilityFloorErrors(built, artifacts.stops.length);
    if (floorErrors.length > 0) {
      for (const e of floorErrors) console.warn(`AVISO: accesibilidad ${e}`);
      console.warn('AVISO: accesibilidad no publicada esta run; se conserva el artefacto previo');
      c.accessibility = { keptPrevious: true, ...built.counts };
    } else {
      accessibility = {
        generatedAt: new Date().toISOString(),
        asOf: built.asOf,
        byCode: built.byCode,
        emtByStopId: built.emtByStopId,
      };
      c.accessibility = built.counts;
    }
  } else {
    c.accessibility = { keptPrevious: 'capas *_Estaciones no disponibles' };
  }

  if (c.frequencies.trips > 0 || c.frequencies.bands > 0) {
    console.log(
      `frequencies: ${c.frequencies.trips} trips plantilla, ${c.frequencies.bands} bandas → ${c.frequencies.departures.toLocaleString('es')} salidas expandidas en query time (orphans: ${c.frequencies.orphanRefs}, filas inválidas: ${c.frequencies.invalidRows})${c.frequencies.indicativeDocs > 0 ? `; ${c.frequencies.indicativeDocs} doc(s) de catálogo con bandas indicativas` : ''}`,
    );
  }
  console.log(`versiones feed: ${JSON.stringify(c.feedVersions)}`);

  const sampleIdx = argv.indexOf('--sample');
  if (sampleIdx !== -1 && argv[sampleIdx + 1]) {
    const sample = artifacts.lineDocs.get(argv[sampleIdx + 1]);
    if (!sample) {
      console.error(`--sample: routeId ${argv[sampleIdx + 1]} no existe`);
    } else {
      console.log(
        JSON.stringify(
          sample.trips ? { ...sample, trips: sample.trips.slice(0, 2) } : sample,
          null,
          2,
        ),
      );
    }
  }

  const feedsHaveShapesFile = feeds.some((f) => f.files['shapes.txt']);
  const shapes = opts.skipShapes
    ? { docs: new Map(), stats: { routes: 0, skipped: true } }
    : buildShapes(feeds, artifacts.lineDocs, artifacts.shapeSelection);
  const s = shapes.stats;

  // Geometrías de líneas retenidas: no se regeneran (el feed no trae sus trips) pero NO se
  // purgan — el objeto R2 de la última generación sigue sirviendo el recorrido. Se listan
  // las claves ANTES de la validación para que el suelo relativo cuente el bucket real.
  // Incluye las de feeds caídos conservados por carryUnavailableFeed (retained y docs de
  // catálogo verbatim)
  const retainedRouteIds = new Set([
    ...(c.retention?.carried ?? []),
    ...(c.retention?.catalogCarried ?? []),
  ]);
  const routeIdOfShapeKey = (key) => key.slice(SHAPES.OBJECT_PREFIX.length, -'.json'.length);
  let existingShapeKeys = [];
  let protectedShapeKeys = new Set();
  if (!opts.skipShapes && feedsHaveShapesFile && token) {
    existingShapeKeys = await r2ListKeys(cfg, token, SHAPES.OBJECT_PREFIX);
    protectedShapeKeys = new Set(
      existingShapeKeys.filter((k) => retainedRouteIds.has(routeIdOfShapeKey(k))),
    );
  }
  if (opts.skipShapes) {
    console.log('Shapes: omitidos (--skip-shapes).');
  } else if (!feedsHaveShapesFile) {
    console.log(
      'AVISO: los feeds no traen shapes.txt; no se generan geometrías (se conservan las existentes en R2).',
    );
  } else {
    console.log(
      `shapes: ${s.routes}/${s.routesWithTrips} líneas con geometría; puntos ${s.pointsOriginal.toLocaleString('es')}→${s.pointsSimplified.toLocaleString('es')}; total ${mb(s.totalBytes ?? 0)}, máx ${kb(s.maxBytes ?? 0)} (${s.maxRouteId})`,
    );
    if (s.worst?.length > 0) console.log(`peores líneas: ${s.worst.join(' | ')}`);
  }

  const errors = [
    ...validateArtifacts(artifacts),
    ...validateShapes(
      feedsHaveShapesFile && !opts.skipShapes,
      shapes,
      prevShapesCount,
      protectedShapeKeys.size,
    ),
  ];
  if (errors.length > 0) {
    console.error('Validación FALLADA (no se escribe nada):');
    for (const e of errors) console.error(` - ${e}`);
    process.exitCode = 1;
    return;
  }
  console.log('Validación superada.');

  const stopsValue = JSON.stringify(artifacts.stops);
  const linesValue = JSON.stringify({ count: artifacts.lines.length, lines: artifacts.lines });
  let totalLineBytes = 0;
  let maxLineBytes = 0;
  let maxLineRoute = '';
  const lineValues = [];
  for (const [routeId, doc] of artifacts.lineDocs) {
    const value = JSON.stringify(doc);
    const bytes = Buffer.byteLength(value);
    totalLineBytes += bytes;
    if (bytes > maxLineBytes) {
      maxLineBytes = bytes;
      maxLineRoute = routeId;
    }
    lineValues.push([`${KV_KEYS.LINE_PREFIX}${routeId}`, value]);
  }
  console.log(
    `artefactos: stops:all ${mb(Buffer.byteLength(stopsValue))} | lines:all ${mb(Buffer.byteLength(linesValue))} | ${lineValues.length} lineas, total ${mb(totalLineBytes)}, max ${mb(maxLineBytes)} (${maxLineRoute})`,
  );

  if (opts.dryRun) {
    console.log(
      `== Dry-run completado en ${((Date.now() - started) / 1000).toFixed(1)}s (sin escrituras) ==`,
    );
    return;
  }

  let writes = 0;
  console.log(`Escribiendo KV (namespace ${cfg.namespaceId})...`);
  writes += await kvPut(cfg, token, KV_KEYS.STOPS_ALL, stopsValue);
  writes += await kvPut(cfg, token, KV_KEYS.LINES_ALL, linesValue);
  if (metroTIMap) {
    writes += await kvPut(cfg, token, KV_KEYS.METRO_TI_MAP, JSON.stringify(metroTIMap));
  }
  if (accessibility) {
    writes += await kvPut(cfg, token, KV_KEYS.ACCESSIBILITY, JSON.stringify(accessibility));
  }
  const chunk = 8;
  for (let i = 0; i < lineValues.length; i += chunk) {
    const part = lineValues.slice(i, i + chunk);
    const sizes = await Promise.all(part.map(([key, value]) => kvPut(cfg, token, key, value)));
    writes += sizes.reduce((a, b) => a + b, 0);
  }
  console.log(
    `Escritos ${2 + lineValues.length + (metroTIMap ? 1 : 0) + (accessibility ? 1 : 0)} valores (${mb(writes)}). Purgando claves obsoletas...`,
  );

  const existing = await kvListLineKeys(cfg, token);
  const wanted = new Set(lineValues.map(([key]) => key));
  const stale = existing.filter((k) => !wanted.has(k));
  for (const key of stale) await kvDelete(cfg, token, key);
  console.log(`Purgadas ${stale.length} claves obsoletas de crtm:line:*.`);

  let shapesMeta = null;
  if (!opts.skipShapes && feedsHaveShapesFile) {
    if (!cfg.r2Bucket)
      throw new Error('No se pudo leer el bucket R2 (binding CRTM_SHAPES) de wrangler.toml');
    console.log(
      `Escribiendo ${shapes.docs.size} geometrías en R2 (bucket ${cfg.r2Bucket}, prefijo ${SHAPES.OBJECT_PREFIX})...`,
    );
    const shapeEntries = [...shapes.docs.entries()].map(([routeId, doc]) => [
      `${SHAPES.OBJECT_PREFIX}${routeId}.json`,
      JSON.stringify(doc),
    ]);
    let shapeBytes = 0;
    const r2chunk = 8;
    for (let i = 0; i < shapeEntries.length; i += r2chunk) {
      const part = shapeEntries.slice(i, i + r2chunk);
      const sizes = await Promise.all(part.map(([key, value]) => r2Put(cfg, token, key, value)));
      shapeBytes += sizes.reduce((a, b) => a + b, 0);
    }
    const existingShapeKeysNow =
      existingShapeKeys.length > 0
        ? existingShapeKeys
        : await r2ListKeys(cfg, token, SHAPES.OBJECT_PREFIX);
    const wantedShapeKeys = new Set(shapeEntries.map(([key]) => key));
    const staleShapes = existingShapeKeysNow.filter(
      (k) =>
        k.startsWith(SHAPES.OBJECT_PREFIX) && !wantedShapeKeys.has(k) && !protectedShapeKeys.has(k),
    );
    for (const key of staleShapes) await r2Delete(cfg, token, key);
    console.log(
      `Escritas ${shapeEntries.length} geometrías (${mb(shapeBytes)}); conservadas ${protectedShapeKeys.size} de líneas retenidas; purgadas ${staleShapes.length} obsoletas de R2.`,
    );
    shapesMeta = {
      bucket: cfg.r2Bucket,
      count: shapeEntries.length + protectedShapeKeys.size,
      totalBytes: shapeBytes,
      maxBytes: s.maxBytes ?? 0,
      maxRouteId: s.maxRouteId,
    };
  }

  const meta = {
    versions: Object.fromEntries(
      FEEDS.map((f) => [
        f.network,
        unavailable[f.network]
          ? {
              // fuente caída esta run: los docs de la red se conservaron de la última
              // publicación (counts.retention / unavailableFeeds). itemModified = último
              // visto: cuando la fuente vuelva, cualquier cambio — o la marca
              // unavailable — fuerza refresco completo y los docs se regeneran solos
              itemModified: prevVersions[f.network]?.itemModified ?? null,
              zipBytes: prevVersions[f.network]?.zipBytes ?? null,
              feedVersions: prevVersions[f.network]?.feedVersions ?? [],
              ...(prevVersions[f.network]?.catalogOnly
                ? { catalogOnly: prevVersions[f.network].catalogOnly }
                : {}),
              unavailable: {
                since:
                  prevVersions[f.network]?.unavailable?.since ??
                  new Date().toISOString().slice(0, 10),
                reason: unavailable[f.network],
              },
            }
          : {
              itemModified: itemMetas[f.network].modified,
              zipBytes: zips[f.network].buf.length,
              feedVersions: c.feedVersions[f.network] ?? [],
              // feeds en modo catálogo (calendario caducado): sus líneas/paradas están en los
              // artefactos pero sin horarios; se registran para que el short-circuit por
              // `modified` siga funcionando
              ...(staleCalendarEnd[f.network] !== undefined
                ? {
                    catalogOnly: `calendario caducado (${staleCalendarEnd[f.network] ?? 'sin fechas'})`,
                  }
                : {}),
            },
      ]),
    ),
    generatedAt: new Date().toISOString(),
    counts: c,
    ...(shapesMeta ? { shapes: shapesMeta } : {}),
  };
  await kvPut(cfg, token, KV_KEYS.META, JSON.stringify(meta));
  console.log(`== CRTM ingest OK en ${((Date.now() - started) / 1000).toFixed(1)}s ==`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err?.message ?? err}`);
    process.exit(1);
  });
}
