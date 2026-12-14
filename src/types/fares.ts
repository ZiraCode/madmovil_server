import type { CRTMNetwork } from './crtm-data';

// Contrato de GET /fares (ANDROID_PETICIONES.md §7). Los precios viven en
// src/data/fares.json (editado a mano contra el BOCM; el cron del CRTM solo VIGILA
// que no salga una resolución nueva). Sin campos polimórficos: cada campo, un tipo.
export type FareKind =
  | 'single'
  | 'tenTrips'
  | 'pass30'
  | 'passYoung'
  | 'tourist'
  | 'supplement'
  | 'free';

// Redes del API que consumen los títulos: las 5 del CRTM + emt
export type FareNetwork = CRTMNetwork | 'emt';

export interface FareSource {
  id: string;
  name: string;
  url: string;
}

export interface FareProduct {
  id: string; // estable, ASCII: la app lo guarda en caché, NUNCA se renombra
  kind: FareKind;
  name: string; // nombre oficial en español
  networks: FareNetwork[];
  zones: string[] | null; // coronas donde vale; null = toda la red de sus networks
  zoneCount: number | null; // nº de zonas (10 viajes interurbanos y Cercanías)
  ageMin: number | null;
  ageMax: number | null;
  priceCents: number; // céntimos enteros
  priceMaxCents: number | null; // rango (sencillo de Metro zona A por estaciones hasta 31/12/2026)
  rule: string | null; // texto corto de la regla de precio variable
  sourceId: string;
  notes: string | null;
}

// Cambios ya aprobados/anunciados pero aún no en vigor: el server los aplica SOLO
// cuando llega validFrom (en fecha de Madrid, sin depender de un despliegue)
export interface FareUpcoming {
  validFrom: string; // YYYY-MM-DD
  sourceId: string;
  products: FareProduct[]; // mismos ids que sustituyen (o ids nuevos si aparecen títulos)
}

// Estado del chequeo diario del BOCM: unknownResolution=true solo si el detector ve
// una resolución de tarifas del Consorcio que el JSON no conoce (knownResolutions)
export interface FareFreshness {
  lastCheckedAt: string; // ISO
  unknownResolution: boolean;
  detail: string | null;
}

export interface FaresData {
  validFrom: string; // YYYY-MM-DD: fecha de entrada en vigor de la hoja de precios
  reviewedAt: string; // YYYY-MM-DD: última revisión manual
  currency: string;
  sources: FareSource[];
  products: FareProduct[];
  upcoming: FareUpcoming | null;
  freshness: FareFreshness;
  knownResolutions: string[]; // CVE del BOCM en los que se basa esta hoja
}
