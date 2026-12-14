import faresJson from '../data/fares.json';
import type { FaresData, FareFreshness, FareKind, FareNetwork, FareProduct } from '../types/fares';

// Hoja de precios empotrada en el worker (editada a mano contra el BOCM; ver
// scripts/check-fares.mjs para la vigilancia diaria y src/data/fares.json para las fuentes)
export const FARES_DATA = faresJson as FaresData;

export const FARE_CROWNS = ['A', 'B1', 'B2', 'B3', 'C1', 'C2', 'E1', 'E2'] as const;
const FARE_KINDS: readonly FareKind[] = [
  'single',
  'tenTrips',
  'pass30',
  'passYoung',
  'tourist',
  'supplement',
  'free',
];
const FARE_NETWORKS: readonly FareNetwork[] = [
  'emt',
  'interurban',
  'urban',
  'ml',
  'metro',
  'cercanias',
];
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Aplica el bloque `upcoming` cuando llega su fecha (en hora de Madrid, via date-utils):
 * sustituye los productos con el mismo id, añade los nuevos y adelanta validFrom — el
 * 1 de enero no puede depender de un despliegue. Con todayISO < validFrom no toca nada.
 */
export function applyUpcomingFares(data: FaresData, todayISO: string): FaresData {
  const upcoming = data.upcoming;
  if (!upcoming || upcoming.validFrom > todayISO) return data;
  const byId = new Map(data.products.map((p) => [p.id, p]));
  for (const product of upcoming.products) byId.set(product.id, product);
  return {
    ...data,
    validFrom: upcoming.validFrom,
    products: [...byId.values()],
    upcoming: null,
  };
}

/**
 * freshness servida = el más reciente entre el estático del JSON (revisión manual) y el
 * del cron (KV). El KV caduca a los 45 días, así que un cron muerto cae al estático solo.
 */
export function mergeFreshness(base: FareFreshness, live: FareFreshness | null): FareFreshness {
  if (live && live.lastCheckedAt >= base.lastCheckedAt) return live;
  return base;
}

/** parse tolerante del doc de freshness del KV (una clave corrupta no puede tumbar /fares) */
export function parseFreshnessKV(raw: string | null): FareFreshness | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FareFreshness>;
    if (
      typeof parsed.lastCheckedAt === 'string' &&
      typeof parsed.unknownResolution === 'boolean' &&
      (parsed.detail === null || typeof parsed.detail === 'string') &&
      !Number.isNaN(Date.parse(parsed.lastCheckedAt))
    ) {
      return {
        lastCheckedAt: parsed.lastCheckedAt,
        unknownResolution: parsed.unknownResolution,
        detail: parsed.detail ?? null,
      };
    }
  } catch {
    // corrupto: ignorar, cae al estático
  }
  return null;
}

/**
 * Validación del JSON editado a mano (la ejecutan los tests en cada CI): una cifra mal
 * transcrita del BOCM no puede llegar a la app. Devuelve la lista de errores (vacía = ok).
 */
export function validateFaresData(data: FaresData): string[] {
  const errors: string[] = [];
  const sourceIds = new Set(data.sources.map((s) => s.id));
  const push = (msg: string) => errors.push(msg);

  if (!ISO_DATE_RE.test(data.validFrom)) push('validFrom no es YYYY-MM-DD');
  if (!ISO_DATE_RE.test(data.reviewedAt)) push('reviewedAt no es YYYY-MM-DD');
  if (data.currency !== 'EUR') push('currency debe ser EUR');

  const validateProduct = (p: FareProduct) => {
    if (!/^[a-z0-9-]+$/.test(p.id)) push(`${p.id}: id no ASCII-estable`);
    if (!FARE_KINDS.includes(p.kind)) push(`${p.id}: kind inválido ${p.kind}`);
    if (!p.name.trim()) push(`${p.id}: name vacío`);
    if (p.networks.length === 0 || p.networks.some((n) => !FARE_NETWORKS.includes(n)))
      push(`${p.id}: networks inválidas`);
    if (p.zones !== null) {
      if (p.zones.length === 0) push(`${p.id}: zones vacío (usar null para toda la red)`);
      for (const z of p.zones)
        if (!FARE_CROWNS.includes(z as (typeof FARE_CROWNS)[number]))
          push(`${p.id}: corona inválida ${z}`);
    }
    if (
      p.zoneCount !== null &&
      (!Number.isInteger(p.zoneCount) || p.zoneCount < 1 || p.zoneCount > 7)
    )
      push(`${p.id}: zoneCount inválido`);
    if (
      p.ageMin !== null &&
      p.ageMax !== null &&
      (p.ageMin < 0 || p.ageMax < 0 || p.ageMin > p.ageMax)
    )
      push(`${p.id}: rango de edad inválido`);
    if (!Number.isInteger(p.priceCents) || p.priceCents < 0) push(`${p.id}: priceCents inválido`);
    if (
      p.priceMaxCents !== null &&
      (!Number.isInteger(p.priceMaxCents) || p.priceMaxCents < p.priceCents)
    )
      push(`${p.id}: priceMaxCents < priceCents`);
    if (!sourceIds.has(p.sourceId)) push(`${p.id}: sourceId desconocido ${p.sourceId}`);
  };

  const seen = new Set<string>();
  for (const p of data.products) {
    if (seen.has(p.id)) push(`products: id duplicado ${p.id}`);
    seen.add(p.id);
    validateProduct(p);
  }

  if (data.upcoming) {
    if (!ISO_DATE_RE.test(data.upcoming.validFrom)) push('upcoming.validFrom no es YYYY-MM-DD');
    if (data.upcoming.validFrom <= data.validFrom)
      push('upcoming.validFrom debe ser posterior a validFrom');
    if (!sourceIds.has(data.upcoming.sourceId)) push('upcoming.sourceId desconocido');
    // los ids de upcoming SUSTITUYEN por diseño a los de products (mismo id): solo cuenta
    // que no haya duplicados DENTRO del bloque
    const upcomingSeen = new Set<string>();
    for (const p of data.upcoming.products) {
      if (upcomingSeen.has(p.id)) push(`upcoming: id duplicado ${p.id}`);
      upcomingSeen.add(p.id);
      validateProduct(p);
    }
  }

  if (!Array.isArray(data.knownResolutions) || data.knownResolutions.length === 0)
    push('knownResolutions vacío');
  else
    for (const cve of data.knownResolutions)
      if (!/^BOCM-\d{8}-\d+$/.test(cve)) push(`knownResolutions: CVE mal formado ${cve}`);

  if (Number.isNaN(Date.parse(data.freshness.lastCheckedAt)))
    push('freshness.lastCheckedAt no es ISO');
  if (typeof data.freshness.unknownResolution !== 'boolean')
    push('freshness.unknownResolution no es booleano');

  return errors;
}
