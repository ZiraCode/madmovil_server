import { describe, expect, it } from 'vitest';
import {
  FARES_DATA,
  applyUpcomingFares,
  mergeFreshness,
  parseFreshnessKV,
  validateFaresData,
} from '../../src/lib/fares';
import type { FaresData, FareFreshness } from '../../src/types/fares';

describe('src/data/fares.json (hoja editada a mano contra el BOCM)', () => {
  it('valida sin errores (ids únicos, sources existen, céntimos, coronas, rangos)', () => {
    expect(validateFaresData(FARES_DATA)).toEqual([]);
  });

  it('los ids son estables y las cifras transcrtas del BOCM-20251231-2/3 son las correctas', () => {
    // valores fijados contra las tablas del BOCM (extracción posicional del 2026-12-14):
    // una regresión involuntaria en la transcripción se caza aquí
    const byId = new Map(FARES_DATA.products.map((p) => [p.id, p]));
    expect(byId.get('metro-a-single')).toMatchObject({
      priceCents: 150,
      priceMaxCents: 200,
      zones: ['A'],
    });
    // la corrección #1 del encargo: el sencillo interurbano es 3,00 € plano (rowspan=5 de
    // la web del CRTM); los precios por zonas son del billete de 10 viajes
    expect(byId.get('interurban-single')).toMatchObject({ priceCents: 300, zoneCount: null });
    expect(byId.get('interurban-10-2z')).toMatchObject({ priceCents: 730, zoneCount: 2 });
    expect(byId.get('interurban-10-6z')).toMatchObject({ priceCents: 2240, zoneCount: 6 });
    // la corrección #2: MetroNorte/Este/Sur comparten 1,50/6,70 (rowspan=3)
    for (const id of ['metro-norte-single', 'metro-este-single', 'metro-sur-single'])
      expect(byId.get(id)).toMatchObject({ priceCents: 150 });
    for (const id of ['metro-norte-10', 'metro-este-10', 'metro-sur-10'])
      expect(byId.get(id)).toMatchObject({ priceCents: 670 });
    // la corrección #3: el precio que paga el usuario del Exprés es 5,00 (5,10 es la
    // tarifa oficial de la inserción 3, apuntada en notes)
    expect(byId.get('emt-airport-express-single')).toMatchObject({
      priceCents: 500,
      notes: expect.stringContaining('5,10'),
    });
    expect(byId.get('metrobus-10')).toMatchObject({ priceCents: 730 });
    expect(byId.get('pass30-a')).toMatchObject({ priceCents: 3270 });
    expect(byId.get('pass-young')).toMatchObject({ priceCents: 1000, ageMin: 15, ageMax: 25 });
    expect(byId.get('pass-7-14')).toMatchObject({ kind: 'free', priceCents: 0 });
    // Tranvía de Parla (ML4): leído con posiciones del PDF (el texto plano revolvía la fila)
    expect(byId.get('tranvia-parla-single')).toMatchObject({ priceCents: 130 });
    expect(byId.get('tranvia-parla-10')).toMatchObject({ priceCents: 510 });
    // Cercanías: por número de zonas propias (Renfe), sin coronas
    expect(byId.get('cercanias-single-2z')).toMatchObject({ priceCents: 170, zones: null });
    expect(byId.get('cercanias-single-green')).toMatchObject({ priceCents: 870 });
  });

  it('conoce las resoluciones del BOCM en las que se basa', () => {
    expect(FARES_DATA.knownResolutions).toContain('BOCM-20251231-2');
    expect(FARES_DATA.knownResolutions).toContain('BOCM-20251231-3');
  });
});

describe('applyUpcomingFares (el cambio de precio no depende de un despliegue)', () => {
  const upcomingProduct = FARES_DATA.upcoming?.products[0];

  it('antes de validFrom la hoja no cambia y upcoming viaja entero', () => {
    const data = applyUpcomingFares(FARES_DATA, '2026-12-31');
    expect(data).toBe(FARES_DATA); // sin copia: nada que aplicar
    const metroA = data.products.find((p) => p.id === 'metro-a-single');
    expect(metroA).toMatchObject({ priceCents: 150, priceMaxCents: 200 });
    expect(data.upcoming?.validFrom).toBe('2027-01-01');
  });

  it('el 1/1/2027 sustituye el producto por su id, adelanta validFrom y retira upcoming', () => {
    expect(upcomingProduct?.id).toBe('metro-a-single');
    const data = applyUpcomingFares(FARES_DATA, '2027-01-01');
    expect(data.validFrom).toBe('2027-01-01');
    expect(data.upcoming).toBeNull();
    const metroA = data.products.find((p) => p.id === 'metro-a-single');
    expect(metroA).toMatchObject({ priceCents: 150, priceMaxCents: null, rule: null });
    // el resto de la hoja no se toca
    expect(data.products.find((p) => p.id === 'pass30-a')).toMatchObject({ priceCents: 3270 });
    expect(data.products).toHaveLength(FARES_DATA.products.length);
  });

  it('un upcoming futuro que aún no llega no se aplica aunque la fecha corra un día menos', () => {
    const data = applyUpcomingFares(FARES_DATA, '2026-12-31T23:59');
    expect(data.products.find((p) => p.id === 'metro-a-single')?.priceMaxCents).toBe(200);
  });

  it('hoja sin upcoming se sirve tal cual', () => {
    const data: FaresData = { ...FARES_DATA, upcoming: null };
    expect(applyUpcomingFares(data, '2030-01-01')).toBe(data);
  });
});

describe('freshness (estática del JSON + chequeo diario del cron en KV)', () => {
  const base: FareFreshness = {
    lastCheckedAt: '2026-12-14T12:00:00.000Z',
    unknownResolution: false,
    detail: null,
  };

  it('gana el chequeo más reciente (el cron es diario, el estático la revisión manual)', () => {
    const live: FareFreshness = {
      lastCheckedAt: '2026-12-15T05:31:00.000Z',
      unknownResolution: true,
      detail: 'BOCM-20261222-5 (Tarifas transporte público…)',
    };
    expect(mergeFreshness(base, live)).toBe(live);
    expect(mergeFreshness(base, null)).toBe(base);
    const older: FareFreshness = {
      lastCheckedAt: '2026-11-01T05:31:00.000Z',
      unknownResolution: false,
      detail: null,
    };
    expect(mergeFreshness(base, older)).toBe(base);
  });

  it('parseFreshnessKV: doc válido pasa, corrupto o incompleto → null (nunca 500)', () => {
    expect(parseFreshnessKV(null)).toBeNull();
    expect(parseFreshnessKV('{no json')).toBeNull();
    expect(parseFreshnessKV(JSON.stringify({ lastCheckedAt: 'no-fecha' }))).toBeNull();
    const doc = JSON.stringify(base);
    expect(parseFreshnessKV(doc)).toEqual(base);
  });
});
