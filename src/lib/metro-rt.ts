import { CRTM_CONFIG } from './config';
import { CROSS_REQUEST_PROMISE_MESSAGE, isCrossRequestPromiseError } from './cross-request';

// API de teleindicadores de Metro de Madrid (serviciosapp.metromadrid.es): los paneles de
// andén que consulta la app oficial, sin autenticación. GET
// /servicios/rest/teleindicadores/{idnumerica} — una llamada por estación FÍSICA devuelve
// TODAS las líneas del intercambiador: { Vtelindicadores: [{ linea, nombreli, estaciontel,
// idnumerica, nombreest, anden, sentido, proximo, siguiente, fechaHoraEmisionPrevision }] }.
// proximo/siguiente son minutos desde fechaHoraEmisionPrevision (el reloj del backend);
// id numérico inválido → { status: 400, message: 'El parámetro IDNUMERICA...' }. Cada
// (línea, andén/sentido) trae UNA fila con proximo o siguiente (o ambos) informados.
//
// El mapeo 4_<n>→idnumerica viaja en crtm:metro:ti-map (capa M4_Estaciones del CRTM,
// escrita por el pipeline): IDESTACION = nuestro código y el CODIGOEMPRESA de la fila
// primaria de la estación física (CODIGOCTMESTACIONREDMETRO) es el id aceptado aquí.
// Verificado en vivo (2026-12-14): Sol 0112→112 (L1+L2+L3), Colombia 0802→802 (L8+L9),
// Nuevos Ministerios 0618→618 (L6+L8+L10); los CODIGOEMPRESA de filas no primarias
// (0208/0306 de Sol) responden vacío → solo mapea la primaria.

interface RawTeleindicador {
  linea?: number | string;
  nombreli?: string;
  nombreest?: string;
  anden?: number | string;
  sentido?: string;
  proximo?: number | null;
  siguiente?: number | null;
  fechaHoraEmisionPrevision?: string;
}

export interface TeleindicadorArrival {
  line: string; // label (linea como string)
  lineName: string | null; // nombreli (itinerario de la línea)
  platform: number | null; // andén
  dest: string | null; // sentido = terminal del sentido ("Valdecarros")
  minutes: number; // proximo o siguiente, desde emissionMs
  isNext: boolean; // true = proximo, false = siguiente
  emissionMs: number; // instante de emisión de la previsión (referencia de minutes)
}

export interface TeleindicadoresSnapshot {
  stationId: number;
  arrivals: TeleindicadorArrival[];
  stationName: string | null; // nombreest (mayúsculas; solo informativo)
  emissionMaxMs: number | null; // reloj del backend: max fechaHoraEmisionPrevision
  fetchedAtMs: number;
}

function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseTeleindicadores(raw: unknown, stationId: number): TeleindicadoresSnapshot | null {
  if (raw === null || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  // {"status":400,...} (id inválido) u otras formas inesperadas → fallo → degradar al widget
  const rows = body.Vtelindicadores;
  if (!Array.isArray(rows)) return null;

  const arrivals: TeleindicadorArrival[] = [];
  let emissionMaxMs: number | null = null;
  let stationName: string | null = null;
  for (const row of rows) {
    const r = row as RawTeleindicador;
    const line = toNumber(r.linea);
    if (line === null) continue;
    const emissionMs =
      typeof r.fechaHoraEmisionPrevision === 'string'
        ? Date.parse(r.fechaHoraEmisionPrevision)
        : NaN;
    if (!Number.isFinite(emissionMs)) continue;
    const proximo = toNumber(r.proximo);
    const siguiente = toNumber(r.siguiente);
    const base: Omit<TeleindicadorArrival, 'minutes' | 'isNext'> = {
      line: String(line),
      lineName: typeof r.nombreli === 'string' ? r.nombreli.trim() : null,
      platform: toNumber(r.anden),
      dest: typeof r.sentido === 'string' ? r.sentido.trim() : null,
      emissionMs,
    };
    if (proximo !== null) arrivals.push({ ...base, minutes: Math.max(0, proximo), isNext: true });
    if (siguiente !== null)
      arrivals.push({ ...base, minutes: Math.max(0, siguiente), isNext: false });
    if (emissionMaxMs === null || emissionMs > emissionMaxMs) emissionMaxMs = emissionMs;
    if (stationName === null && typeof r.nombreest === 'string') stationName = r.nombreest;
  }
  arrivals.sort((a, b) => a.emissionMs + a.minutes * 60_000 - (b.emissionMs + b.minutes * 60_000));

  return { stationId, arrivals, stationName, emissionMaxMs, fetchedAtMs: Date.now() };
}

// Caché por isolate + single-flight: 1 fetch por estación como máximo cada CACHE_TTL_MS
interface TICacheEntry {
  snapshot: TeleindicadoresSnapshot;
  fetchedAtMs: number;
}

const tiCache = new Map<string, TICacheEntry>();
const tiInflight = new Map<string, Promise<TeleindicadoresSnapshot | null>>();
// Caché negativa: un fallo se recuerda durante CACHE_TTL_MS para no pagar el timeout de
// fetch en cada petición mientras la API está caída (patrón C-6 del widget)
const tiFailures = new Map<string, number>();

function pruneFifo<T>(map: Map<string, T>, ageOf: (value: T) => number): void {
  if (map.size <= CRTM_CONFIG.METRO_RT.CACHE_MAX_ENTRIES) return;
  const now = Date.now();
  for (const [key, value] of map) {
    if (now - ageOf(value) >= CRTM_CONFIG.METRO_RT.CACHE_TTL_MS) map.delete(key);
  }
  while (map.size > CRTM_CONFIG.METRO_RT.CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [key, value] of map) {
      if (ageOf(value) < oldest) {
        oldest = ageOf(value);
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    map.delete(oldestKey);
  }
}

function pruneTICache(): void {
  pruneFifo(tiCache, (entry) => entry.fetchedAtMs);
  pruneFifo(tiFailures, (failedAt) => failedAt);
}

function teleindicadoresUrl(stationId: number): string {
  return `${CRTM_CONFIG.METRO_RT.BASE_URL}${stationId}`;
}

async function fetchTeleindicadores(stationId: number): Promise<TeleindicadoresSnapshot | null> {
  try {
    const res = await fetch(teleindicadoresUrl(stationId), {
      headers: { 'User-Agent': CRTM_CONFIG.METRO_RT.USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(CRTM_CONFIG.METRO_RT.FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = parseTeleindicadores(await res.json(), stationId);
    if (parsed === null) console.warn(`Teleindicadores Metro ${stationId}: respuesta inesperada`);
    return parsed;
  } catch (error) {
    console.warn(
      `Teleindicadores Metro ${stationId} no disponibles: ${error instanceof Error ? error.message : error}`,
    );
    // stale-serve: fallo tras caducar el TTL → última instantánea hasta STALE_MAX_AGE_MS
    const cached = tiCache.get(String(stationId));
    if (cached && Date.now() - cached.fetchedAtMs < CRTM_CONFIG.METRO_RT.STALE_MAX_AGE_MS) {
      return cached.snapshot;
    }
    return null;
  }
}

function startTIRefresh(stationId: number): Promise<TeleindicadoresSnapshot | null> {
  const key = String(stationId);
  const pending = fetchTeleindicadores(stationId)
    .then((snapshot) => {
      if (snapshot) {
        tiFailures.delete(key);
        tiCache.set(key, { snapshot, fetchedAtMs: snapshot.fetchedAtMs });
      } else {
        tiFailures.set(key, Date.now());
      }
      pruneTICache();
      return snapshot;
    })
    .finally(() => {
      tiInflight.delete(key);
    });
  tiInflight.set(key, pending);
  return pending;
}

/**
 * Board de teleindicadores de una estación física de metro (idnumérica), cacheado por
 * isolate. null = API no disponible (el llamador degrada al widget del CRTM)
 */
export async function getTeleindicadores(
  stationId: number,
): Promise<TeleindicadoresSnapshot | null> {
  const key = String(stationId);
  const cached = tiCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < CRTM_CONFIG.METRO_RT.CACHE_TTL_MS) {
    return cached.snapshot;
  }
  const failedAt = tiFailures.get(key);
  if (failedAt !== undefined && Date.now() - failedAt < CRTM_CONFIG.METRO_RT.CACHE_TTL_MS) {
    return null;
  }
  let pending = tiInflight.get(key);
  if (!pending) pending = startTIRefresh(stationId);
  try {
    return await pending;
  } catch (error) {
    // fetchTeleindicadores nunca rechaza: un rechazo del inflight solo puede ser la
    // promesa zombi del runtime (ver cross-request.ts). Limpieza + reintento con fetch
    // fresco bajo ESTA petición (misma guarda que los 5 single-flight, 2026-12-03)
    if (!isCrossRequestPromiseError(error)) throw error;
    tiInflight.delete(key);
    return startTIRefresh(stationId);
  }
}

export function isTeleindicadoresFresh(snapshot: TeleindicadoresSnapshot): boolean {
  // Frescura por NUESTRO fetch OK; el reloj del backend (fechaHoraEmisionPrevision) como
  // límite holgado contra fuentes congeladas (mismo criterio que widget/Renfe)
  if (Date.now() - snapshot.fetchedAtMs >= CRTM_CONFIG.METRO_RT.STALE_MAX_AGE_MS) return false;
  if (snapshot.emissionMaxMs === null) return true;
  return Date.now() - snapshot.emissionMaxMs < CRTM_CONFIG.METRO_RT.EMISSION_MAX_AGE_MS;
}

// Limpieza para tests
export function __resetTeleindicadoresCache(): void {
  tiCache.clear();
  tiInflight.clear();
  tiFailures.clear();
}

// Inyección para tests de la guarda anti-zombi (cross-request)
export function __poisonTIInflight(stationId: number): void {
  const zombie: Promise<TeleindicadoresSnapshot | null> = Promise.reject(
    new Error(CROSS_REQUEST_PROMISE_MESSAGE),
  );
  zombie.catch(() => {});
  tiInflight.set(String(stationId), zombie);
}
