import type { Env } from '../types';
import type { CRTMAccessibilityMap, StopAccessibility } from '../types/crtm-data';
import { CRTM_CONFIG } from './config';
import { createArtifactMemo, getCachedArtifact } from './kv-cache';

// Grado de accesibilidad por parada (ANDROID_PETICIONES.md §6): artefacto crtm:accessibility
// escrito por el pipeline desde las capas *_Estaciones del ArcGIS del CRTM. Artefacto
// OPCIONAL (patrón crtm:metro:ti-map): ausente —deploy del worker antes de la run que lo
// escribe— o corrupto → null, y las respuestas sirven accessibility: null +
// accessibilityAsOf: null. NUNCA 503 por un artefacto secundario.
const accessibilityMemo = createArtifactMemo<CRTMAccessibilityMap | null>(
  CRTM_CONFIG.CACHE_KEYS.ACCESSIBILITY,
  CRTM_CONFIG.ARTIFACTS_MEMO_TTL_MS,
);

export function getAccessibilityMap(env: Env): Promise<CRTMAccessibilityMap | null> {
  return getCachedArtifact<CRTMAccessibilityMap | null>(
    env,
    accessibilityMemo,
    async () => null,
    (raw) => (raw ? (JSON.parse(raw) as CRTMAccessibilityMap) : null),
  ).catch(() => null);
}

// Campos de FICHA (una sola parada): el grado y la fecha del dato juntos, para que la UI
// pueda decir "según el CRTM, mayo de 2026". null = sin dato, nunca se supone.
export function stopAccessibilityFields(
  acc: CRTMAccessibilityMap | null,
  grade: StopAccessibility | null,
): { accessibility: StopAccessibility | null; accessibilityAsOf: string | null } {
  return { accessibility: grade, accessibilityAsOf: acc?.asOf ?? null };
}

// Grado de una parada CRTM (códigos 4_x / 10_x / r_x / bus)
export function crtmStopAccessibility(
  acc: CRTMAccessibilityMap | null,
  code: string,
): { accessibility: StopAccessibility | null; accessibilityAsOf: string | null } {
  return stopAccessibilityFields(acc, acc?.byCode[code] ?? null);
}

/** Grado de una parada EMT por stopId (join M6 hecho en el pipeline) */
export function emtStopAccessibility(
  acc: CRTMAccessibilityMap | null,
  stopId: string,
): { accessibility: StopAccessibility | null; accessibilityAsOf: string | null } {
  return stopAccessibilityFields(acc, acc?.emtByStopId[stopId] ?? null);
}

/** Solo el grado, para LISTAS: la fecha va una vez a nivel `data` (una por dataset) */
export function crtmStopAccessibilityGrade(
  acc: CRTMAccessibilityMap | null,
  code: string,
): StopAccessibility | null {
  return acc?.byCode[code] ?? null;
}

/** Igual para listas de paradas EMT */
export function emtStopAccessibilityGrade(
  acc: CRTMAccessibilityMap | null,
  stopId: string,
): StopAccessibility | null {
  return acc?.emtByStopId[stopId] ?? null;
}

/** La fecha del dataset para las listas (data.accessibilityAsOf) */
export function accessibilityAsOf(acc: CRTMAccessibilityMap | null): string | null {
  return acc?.asOf ?? null;
}
