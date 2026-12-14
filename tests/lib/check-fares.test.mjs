import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { parseBocmSearch, findUnknownResolutions } from '../../scripts/check-fares.mjs';

// Recorte de las respuestas REALES del buscador del BOCM (search-free, 2026-12-14):
// la inserción 3 (Tarifas 2026), la 2 (Precios 2026) y la histórica de 2023
const fixtureHtml = fs.readFileSync(
  new URL('../fixtures/bocm-search.html', import.meta.url),
  'utf8',
);

describe('parseBocmSearch (resultados del buscador del BOCM)', () => {
  it('encuentra las resoluciones del Consorcio con su CVE y descarta el resto', () => {
    const entries = parseBocmSearch(fixtureHtml);
    const cves = entries.map((e) => e.cve);
    expect(cves).toContain('BOCM-20251231-3'); // Tarifas transporte público 2026
    expect(cves).toContain('BOCM-20251231-2'); // Precios transporte público 2026
    expect(cves).toContain('BOCM-20230102-20'); // histórica (Tarifas 2023)
    expect(entries.length).toBe(3); // sin falsos positivos de otros organismos

    const tarifas2026 = entries.find((e) => e.cve === 'BOCM-20251231-3');
    expect(tarifas2026.ymd).toBe('20251231');
    expect(tarifas2026.title).toContain('Tarifas transporte');
    expect(tarifas2026.title).toContain('Resolución');
  });

  it('html sin resultados o con otro formato → lista vacía (detector ciego, no revienta)', () => {
    expect(parseBocmSearch('<html><body>mantenimiento</body></html>')).toEqual([]);
    expect(parseBocmSearch('')).toEqual([]);
  });
});

describe('findUnknownResolutions (alarmas de precios viejos)', () => {
  const entries = parseBocmSearch(fixtureHtml);
  const known2026 = ['BOCM-20251231-2', 'BOCM-20251231-3'];

  it('con las dos resoluciones conocidas no hay aviso y el parser se da por sano', () => {
    const { unknown, seenKnown } = findUnknownResolutions(entries, known2026);
    expect(unknown).toEqual([]);
    expect(seenKnown).toHaveLength(2);
  });

  it('una resolución del mismo día que no está en knownResolutions salta la alarma', () => {
    // las anuales se publican el 31/12: el ancla son las fechas de las CONOCIDAS, no el
    // validFrom de la hoja (las CVE 20251231 sostienen los precios de 2026)
    const { unknown } = findUnknownResolutions(entries, ['BOCM-20251231-2']);
    expect(unknown.map((e) => e.cve)).toEqual(['BOCM-20251231-3']);
  });

  it('las resoluciones históricas (anteriores a las conocidas) no son aviso', () => {
    const { unknown } = findUnknownResolutions(entries, known2026);
    // BOCM-20230102-20 está en la página pero es de 2023: ignorada
    expect(unknown).toEqual([]);
  });

  it('una resolución futura (p. ej. las tarifas 2027) también salta aunque se anuncie en upcoming', () => {
    // el día que se publique la 2027, el JSON debe añadir su CVE a knownResolutions al
    // revisarla; hasta entonces el detector avisa — es el comportamiento buscado
    const futurista = [...entries, { cve: 'BOCM-20261222-5', ymd: '20261222', title: 'Tarifas x' }];
    const { unknown } = findUnknownResolutions(futurista, known2026);
    expect(unknown.map((e) => e.cve)).toEqual(['BOCM-20261222-5']);
  });
});
