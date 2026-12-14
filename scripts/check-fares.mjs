// Chequeo diario de tarifas (ANDROID_PETICIONES.md §7): SOLO LECTURA del buscador del
// BOCM. Nunca reescribe precios — la hoja de src/data/fares.json se edita a mano. Lo que
// hace: buscar "tarifas/precios transporte público", quedarse con las resoluciones del
// Consorcio, compararlas con las knownResolutions del JSON y escribir en KV el estado del
// chequeo (fares:freshness, TTL 45 días) que GET /fares sirve en data.freshness.
// Una resolución NUEVA (no conocida y ≥ validFrom) no falla la run: imprime un
// ::warning:: de Actions para que se revise el JSON.
// Uso: node scripts/check-fares.mjs  (CLOUDFLARE_API_TOKEN opcional: sin él no escribe KV)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWranglerConfig, kvValueUrl, cfFetch, withRetries } from './crtm-ingest.mjs';

const UA = 'madmovil-api/1.0 (https://madmovil.es)';
const BOCM_SEARCH = (q) =>
  `https://www.bocm.es/search-free?search_api_aggregation_1=${encodeURIComponent(q)}`;
const SEARCHES = ['tarifas transporte público', 'precios transporte público'];
const FRESHNESS_KEY = 'fares:freshness';
const FRESHNESS_TTL_SEC = 45 * 24 * 60 * 60;

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readFaresJson() {
  const raw = fs.readFileSync(path.join(HERE, '../src/data/fares.json'), 'utf8');
  return JSON.parse(raw);
}

function stripTags(html) {
  return String(html)
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resoluciones de tarifas del Consorcio presentes en una página de resultados del
 * buscador del BOCM (search-free). Cada resultado es un <article about="/bocm-YYYYMMDD-n">
 * con el organismo en un field-item y el asunto en la short-description.
 * Pura para tests: [{ cve, ymd, title }] filtrado por Consorcio + (Tarifas|Precios) transporte.
 */
export function parseBocmSearch(html) {
  const entries = [];
  const blocks = String(html)
    .split(/<article[\s>]/)
    .slice(1);
  for (const block of blocks) {
    const body = block.split('</article>')[0] ?? block;
    // CVE del anuncio: aparece en los enlaces de descarga (BOCM-YYYYMMDD-n.PDF/.json) y en
    // el about del article (/bocm-YYYYMMDD-n); primera coincidencia del bloque = el propio
    const cveMatch = /BOCM-(\d{8})-(\d+)(?:[."/]|$)/i.exec(body);
    if (!cveMatch) continue;
    const [, ymd, num] = cveMatch;
    const text = stripTags(body);
    if (!/consorcio regional de transportes/i.test(text)) continue;
    if (!/(tarifas|precios) transporte/i.test(text)) continue;
    const titleMatch = /field-name-field-short-description[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(body);
    entries.push({
      cve: `BOCM-${ymd}-${num}`,
      ymd,
      title: titleMatch ? stripTags(titleMatch[1]).slice(0, 160) : null,
    });
  }
  return entries;
}

/**
 * Resoluciones que el JSON no conoce: CVE fuera de knownResolutions y publicada EN o
 * DESPUÉS de la más reciente conocida (el ancla son las fechas de las conocidas, no el
 * validFrom: las hojas anuales se publican el 31/12 anterior, p. ej. las CVE 20251231
 * sostienen los precios de 2026). Las históricas más viejas (p. ej. la bonificación de
 * julio de 2023) no son aviso. Devuelve también las conocidas vistas, para validar que
 * el parser sigue funcionando (si el buscador cambia el HTML y no ve NADA, es fallo).
 */
export function findUnknownResolutions(entries, knownResolutions) {
  const known = new Set(knownResolutions);
  let maxKnownYmd = '00000000';
  for (const cve of knownResolutions) {
    const ymd = /^BOCM-(\d{8})-\d+$/.exec(cve)?.[1];
    if (ymd && ymd > maxKnownYmd) maxKnownYmd = ymd;
  }
  const unknown = [];
  const seenKnown = [];
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.cve)) continue;
    seen.add(entry.cve);
    if (known.has(entry.cve)) {
      seenKnown.push(entry);
    } else if (entry.ymd >= maxKnownYmd) {
      unknown.push(entry);
    }
  }
  unknown.sort((a, b) => a.ymd.localeCompare(b.ymd));
  return { unknown, seenKnown };
}

async function fetchSearch(query) {
  const res = await fetch(BOCM_SEARCH(query), {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`BOCM search "${query}" -> HTTP ${res.status}`);
  return res.text();
}

async function writeFreshness(cfg, token, freshness) {
  const url = `${kvValueUrl(cfg, FRESHNESS_KEY)}?expiration_ttl=${FRESHNESS_TTL_SEC}`;
  await withRetries(
    () =>
      cfFetch(cfg, token, url, {
        method: 'PUT',
        body: JSON.stringify(freshness),
        headers: { 'Content-Type': 'text/plain' },
      }),
    `fares:freshness`,
  );
}

export async function main() {
  const fares = readFaresJson();
  const entries = [];
  for (const [i, query] of SEARCHES.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1100)); // 1 req/s por host
    entries.push(...parseBocmSearch(await fetchSearch(query)));
  }
  const { unknown, seenKnown } = findUnknownResolutions(entries, fares.knownResolutions);

  // Parser ciego (layout del buscador cambiado o caído): NO se avanza lastCheckedAt de un
  // chequeo que no ha visto ni las resoluciones conocidas — el server muestra el estático
  if (seenKnown.length === 0) {
    console.warn(
      '::warning::check-fares: el buscador del BOCM no ha devuelto ninguna resolución ' +
        'de tarifas del Consorcio (¿ha cambiado el HTML?); no se actualiza freshness',
    );
    console.log('LAST CHECK: NO CONFIRMADO (sin resoluciones conocidas a la vista)');
    return 0;
  }

  const freshness = {
    lastCheckedAt: new Date().toISOString(),
    unknownResolution: unknown.length > 0,
    detail:
      unknown.length > 0
        ? `Resolución(es) del CRTM no reflejadas en src/data/fares.json: ${unknown
            .map((e) => `${e.cve}${e.title ? ` (${e.title})` : ''}`)
            .join(' | ')}`
        : null,
  };

  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (token) {
    const cfg = readWranglerConfig();
    await writeFreshness(cfg, token, freshness);
    console.log(`fares:freshness escrita (unknownResolution=${freshness.unknownResolution})`);
  } else {
    console.log('AVISO: sin CLOUDFLARE_API_TOKEN; no se escribe freshness en KV (solo lectura)');
  }

  if (unknown.length > 0) {
    console.warn(`::warning::PRECIOS POSIBLEMENTE VIEJOS: ${freshness.detail}`);
    console.log(`LAST CHECK: ${unknown.length} RESOLUCIÓN(ES) NUEVAS SIN REVISAR`);
  } else {
    console.log(
      `LAST CHECK OK: ${seenKnown.length} resolución(es) conocida(s), ninguna nueva (hoja ${fares.validFrom})`,
    );
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // el chequeo es best-effort: no tumba la run del cron, solo avisa
    console.warn(`::warning::check-fares falló: ${err?.message ?? err}`);
    process.exit(0);
  });
}
