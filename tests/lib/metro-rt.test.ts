import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRTM_CONFIG } from '../../src/lib/config';
import {
  getTeleindicadores,
  isTeleindicadoresFresh,
  __resetTeleindicadoresCache,
  __poisonTIInflight,
} from '../../src/lib/metro-rt';
import { CRTM_TEST_NOW, metroTeleindicadoresBodyFixture } from '../fixtures/crtm';

function tiFetchMock(nowMs = CRTM_TEST_NOW, opts: { frozen?: boolean; empty?: boolean } = {}) {
  const body = metroTeleindicadoresBodyFixture(nowMs, opts);
  return vi.fn().mockImplementation((url: string | URL) => {
    const u = String(url);
    if (u === `${CRTM_CONFIG.METRO_RT.BASE_URL}168`) {
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }
    return Promise.reject(new Error(`URL inesperada: ${u}`));
  });
}

describe('metro-rt: parse de teleindicadores', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date(CRTM_TEST_NOW));
    __resetTeleindicadoresCache();
  });

  afterEach(() => {
    __resetTeleindicadoresCache();
    vi.unstubAllGlobals();
  });

  it('expande proximo y siguiente en llegadas con andén y destino, ordenadas por estimado', async () => {
    vi.stubGlobal('fetch', tiFetchMock());

    const snapshot = await getTeleindicadores(168);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.stationId).toBe(168);
    expect(snapshot!.stationName).toBe('Pinar de Chamartín');
    // 6 filas → 7 llegadas (proximo+siguiente de la primera): la ruta filtra después la
    // ya efectiva (emission -120 s + proximo 1 = estimado -60 s) y la de +90 min
    expect(snapshot!.arrivals).toHaveLength(7);
    // orden por instante estimado: la ya efectiva va primera
    expect(snapshot!.arrivals.map((a) => a.minutes)).toEqual([1, 2, 5, 7, 8, 12, 90]);
    expect(snapshot!.arrivals[0]).toMatchObject({
      platform: 2,
      minutes: 1,
      dest: 'Pinar de Chamartín',
    });
    expect(snapshot!.arrivals[1]).toMatchObject({
      line: '1',
      lineName: 'PINAR DE CHAMARTIN-VALDECARROS',
      platform: 1,
      dest: 'Valdecarros',
      isNext: true,
    });
    // L2 del intercambiador: la estación física devuelve TODAS sus líneas, el stop de
    // stops:all solo lista la propia (caso Sol en producción: 4_12 = L1, el board L1+L2+L3)
    expect(snapshot!.arrivals[3]).toMatchObject({ line: '2', platform: 3, dest: 'Las Rosas' });
    expect(snapshot!.arrivals[4]).toMatchObject({ line: '2', platform: 4, dest: 'Cuatro Caminos' });
    expect(snapshot!.arrivals[2]).toMatchObject({ platform: 2, dest: 'Pinar de Chamartín' });
    expect(snapshot!.arrivals[5]).toMatchObject({ isNext: false, minutes: 12 });
    expect(snapshot!.emissionMaxMs).toBe(CRTM_TEST_NOW);
    expect(isTeleindicadoresFresh(snapshot!)).toBe(true);
  });

  it('board vacío (Vtelindicadores []) es snapshot válido, no error', async () => {
    vi.stubGlobal('fetch', tiFetchMock(CRTM_TEST_NOW, { empty: true }));

    const snapshot = await getTeleindicadores(168);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.arrivals).toEqual([]);
    expect(snapshot!.emissionMaxMs).toBeNull();
    expect(isTeleindicadoresFresh(snapshot!)).toBe(true);
  });

  it('cuerpo inesperado (id inválido: {"status":400}) → null (degradación al widget)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              status: 400,
              message: 'El parámetro IDNUMERICA debe ser un valor numérico.',
            }),
            { status: 200 },
          ),
        ),
      ),
    );

    expect(await getTeleindicadores(999)).toBeNull();
  });

  it('caché por isolate: dos llamadas comparten un solo fetch dentro del TTL', async () => {
    const fetchMock = tiFetchMock();
    vi.stubGlobal('fetch', fetchMock);

    await getTeleindicadores(168);
    await getTeleindicadores(168);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caché negativa: un fallo se recuerda durante el TTL (no se paga el timeout en cada petición)', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await getTeleindicadores(168)).toBeNull();
    expect(await getTeleindicadores(168)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stale-serve: fallo tras caducar el TTL sirve la última instantánea hasta 3 min', async () => {
    vi.stubGlobal('fetch', tiFetchMock());
    await getTeleindicadores(168);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')));
    vi.setSystemTime(new Date(CRTM_TEST_NOW + CRTM_CONFIG.METRO_RT.CACHE_TTL_MS + 1000));
    const stale = await getTeleindicadores(168);
    expect(stale).not.toBeNull();
    expect(stale!.arrivals).toHaveLength(7);
  });

  it('fuente congelada (emission >10 min) → isTeleindicadoresFresh false', async () => {
    vi.stubGlobal('fetch', tiFetchMock(CRTM_TEST_NOW, { frozen: true }));

    const snapshot = await getTeleindicadores(168);

    expect(snapshot).not.toBeNull();
    expect(isTeleindicadoresFresh(snapshot!)).toBe(false);
  });

  it('snapshot caducado por NUESTRO fetch (>3 min) también se considera no fresco', async () => {
    vi.stubGlobal('fetch', tiFetchMock());
    const snapshot = await getTeleindicadores(168);
    vi.setSystemTime(new Date(CRTM_TEST_NOW + CRTM_CONFIG.METRO_RT.STALE_MAX_AGE_MS + 1000));
    expect(isTeleindicadoresFresh(snapshot!)).toBe(false);
  });

  it('auto-curación cross-request: promesa zombi del inflight se expulsa y reintenta', async () => {
    const fetchMock = tiFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    __poisonTIInflight(168);

    const snapshot = await getTeleindicadores(168);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.arrivals).toHaveLength(7);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
