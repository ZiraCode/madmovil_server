import { describe, expect, it } from 'vitest';
import { jsonBody } from '../helpers/json';
import app from '../../src/index';
import { FARES_CONFIG } from '../../src/lib/config';
import { FARES_DATA } from '../../src/lib/fares';
import type { FaresData } from '../../src/types/fares';
import { mockEnv, mockKV, mockRateLimiter } from '../helpers/mock-kv';
import { patchAppRequestWithUA } from '../helpers/ua';

const rawRequest = patchAppRequestWithUA(app);

describe('GET /fares', () => {
  it('sirve la hoja empotrada con sus fuentes y Cache-Control public 3600', async () => {
    const res = await app.request('/fares', {}, mockEnv());

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Vary')).toBe('Origin');
    const body = await jsonBody(res);
    expect(body.status).toBe('success');
    expect(body.message).toContain(FARES_DATA.validFrom);
    const data = body.data as FaresData;
    expect(data.validFrom).toBe(FARES_DATA.validFrom);
    expect(data.currency).toBe('EUR');
    expect(data.products.length).toBeGreaterThan(50);
    expect(data.sources.some((s) => s.id === 'bocm-precios-2026')).toBe(true);

    // invariante al cambio de día del upcoming: el sencillo de Metro zona A cuesta
    // 1,50 € hoy (con regla por estaciones) y 1,50 € únicos desde 2027
    const metroA = data.products.find((p) => p.id === 'metro-a-single');
    expect(metroA).toMatchObject({ priceCents: 150 });
    if (data.upcoming === null) {
      expect(metroA).toMatchObject({ priceMaxCents: null });
    } else {
      expect(data.upcoming.validFrom).toBe('2027-01-01');
      expect(metroA).toMatchObject({ priceMaxCents: 200 });
    }
    // la corrección #1 del encargo (rowspan de la web del CRTM)
    const interurban = data.products.find((p) => p.id === 'interurban-single');
    expect(interurban).toMatchObject({ priceCents: 300, zoneCount: null });
  });

  it('freshness del cron (KV) gana a la estática cuando es más reciente', async () => {
    const kv = mockKV();
    const live = {
      lastCheckedAt: '2026-12-15T05:31:02.000Z',
      unknownResolution: true,
      detail: 'Resolución BOCM-20270101-9 sin revisar',
    };
    kv.set(FARES_CONFIG.FRESHNESS_KEY, JSON.stringify(live));

    const body = await jsonBody(await app.request('/fares', {}, mockEnv(kv)));

    expect(body.data.freshness).toEqual(live);
  });

  it('sin clave freshness en KV (cron aún sin correr) → freshness estática del JSON', async () => {
    const body = await jsonBody(await app.request('/fares', {}, mockEnv()));

    expect(body.data.freshness).toEqual(FARES_DATA.freshness);
  });

  it('clave freshness corrupta → estática sin 500 (una clave rota no tumba /fares)', async () => {
    const kv = mockKV();
    kv.set(FARES_CONFIG.FRESHNESS_KEY, '{no es json');

    const res = await app.request('/fares', {}, mockEnv(kv));

    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.data.freshness).toEqual(FARES_DATA.freshness);
  });

  it('comparte el grupo de rate limit de /lines (clave lines:ip)', async () => {
    const limiter = mockRateLimiter();
    const env = mockEnv(mockKV(), limiter);

    await app.request('/fares', { headers: { 'cf-connecting-ip': '5.6.7.8' } }, env);

    expect(limiter.calls).toEqual(['lines:5.6.7.8']);
  });

  it('bot-filter: sin User-Agent → 403', async () => {
    const res = await rawRequest('/fares', {}, mockEnv());

    expect(res.status).toBe(403);
  });
});
