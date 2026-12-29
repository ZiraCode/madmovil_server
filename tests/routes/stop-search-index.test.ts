import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import { CRTM_CONFIG, EMT_CONFIG } from '../../src/lib/config';
import * as searchIndex from '../../src/lib/search-index';
import { jsonBody } from '../helpers/json';
import { mockEnv, mockKV } from '../helpers/mock-kv';

const UA = { headers: { 'User-Agent': 'vitest' } };

function envWithStops() {
  const kv = mockKV();
  kv.set(
    CRTM_CONFIG.CACHE_KEYS.STOPS_ALL,
    JSON.stringify([
      {
        code: '06002',
        name: 'Plaza Mayor',
        address: null,
        lat: 40.4,
        lon: -3.7,
        zone: 'A',
        municipality: 'Madrid',
        lines: ['1'],
      },
    ]),
  );
  kv.set(
    EMT_CONFIG.CACHE_KEYS.STOPS_ALL,
    JSON.stringify([
      {
        stopId: '62',
        name: 'Cibeles',
        coordinates: { latitude: 40.4, longitude: -3.7 },
        lines: ['1'],
      },
    ]),
  );
  return mockEnv(kv);
}

// El SSR de cada ficha busca por código: construir el índice normalizado (3 normalizeText por
// parada) solo para eso era la mitad de la CPU de la ruta en un isolate frío
describe('/stops/search por código no construye el índice de texto', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['/crtm/stops/search?stopId=06002', 'code', '06002', 'crtmStopIndex'],
    ['/stops/search?stopId=62', 'stopId', '62', 'emtStopIndex'],
  ] as const)('%s', async (path, field, id, builder) => {
    const spy = vi.spyOn(searchIndex, builder);
    const res = await app.request(path, UA, envWithStops());
    const body = await jsonBody(res);

    expect(res.status).toBe(200);
    expect(body.data.count).toBe(1);
    expect(body.data.stops[0][field]).toBe(id);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([['/crtm/stops/search?stopId=6002'], ['/stops/search?stopId=062']])(
    '%s: el código se compara tal cual, los ceros importan',
    async (path) => {
      const body = await jsonBody(await app.request(path, UA, envWithStops()));
      expect(body.data.count).toBe(0);
    },
  );

  it.each([
    ['/crtm/stops/search?name=plaza', 'crtmStopIndex'],
    ['/stops/search?name=cibeles', 'emtStopIndex'],
  ] as const)('%s sigue usando el índice', async (path, builder) => {
    const spy = vi.spyOn(searchIndex, builder);
    const body = await jsonBody(await app.request(path, UA, envWithStops()));
    expect(body.data.count).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
