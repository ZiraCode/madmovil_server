import { Hono } from 'hono';
import type { Env } from '../types';
import type { FaresData, FareFreshness } from '../types/fares';
import { FARES_DATA, applyUpcomingFares, mergeFreshness, parseFreshnessKV } from '../lib/fares';
import { FARES_CONFIG } from '../lib/config';
import { madridWallClock } from '../lib/date-utils';

/**
 * GET /fares — Precios de billetes y abonos en vigor (ANDROID_PETICIONES.md §7).
 * La hoja de precios viaja empotrada en el worker (src/data/fares.json, transcrita del
 * BOCM); `upcoming` se aplica solo cuando llega su fecha, en hora de Madrid, sin
 * depender de un despliegue. freshness llega del chequeo diario del cron (KV opcional:
 * scripts/check-fares.mjs) y cae al estático si falta o está corrupto.
 * Cache-Control public 3600 (la app la guarda en disco y la refresca 1 vez al día).
 */
const fares = new Hono<{ Bindings: Env }>();

fares.get('/', async (c) => {
  // estado del chequeo del BOCM (opcional; una clave corrupta no tumba la respuesta)
  let liveFreshness: FareFreshness | null = null;
  try {
    liveFreshness = parseFreshnessKV(await c.env.EMT_CACHE.get(FARES_CONFIG.FRESHNESS_KEY));
  } catch (error) {
    console.warn('fares: lectura de freshness fallida, se sirve la estática:', error);
  }

  const data: FaresData = applyUpcomingFares(
    { ...FARES_DATA, freshness: mergeFreshness(FARES_DATA.freshness, liveFreshness) },
    madridWallClock(Date.now()).dateISO,
  );

  return c.json(
    {
      status: 'success',
      message: `Precios en vigor desde ${data.validFrom} (${data.products.length} títulos; revisados ${data.reviewedAt})`,
      data,
      timestamp: new Date().toISOString(),
    },
    200,
    { 'Cache-Control': 'public, max-age=3600' },
  );
});

export { fares };
