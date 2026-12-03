// Detección del error del runtime de Cloudflare por esperar una promesa creada en el
// contexto de una petición que ya terminó ("This promise was created by a request that
// has since ended, so it can never settle"). Le pasa a los single-flight que memoizan
// promesas inflight en estado global del isolate (kv-cache, crtm-rt, crtm-widget,
// crtm-cache): si el cliente se desconecta con el fetch subyacente pendiente — el board
// aborta su refresco anterior, o el usuario recarga — la promesa queda zombi (su .finally
// de limpieza nunca corre) y CADA petición posterior que la espere en ese isolate falla.
// Hallazgo 2026-12-03: aislados envenenados por parada en /crtm/stops/arrivals (500s
// instantáneos; una ficha quedaba "Actualizando…" para siempre). Los single-flight
// detectan este rechazo, limpian su memo y reintentan bajo la petición VIVA.
export const CROSS_REQUEST_PROMISE_MESSAGE =
  'This promise was created by a request that has since ended, so it can never settle.';

export function isCrossRequestPromiseError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(CROSS_REQUEST_PROMISE_MESSAGE);
}
