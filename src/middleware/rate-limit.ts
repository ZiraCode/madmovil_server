import type { Context, Next } from 'hono';
import type { Env } from '../types';
import { secureEqual } from '../lib/secure-equal';

// Debe coincidir con ratelimits.simple.period de wrangler.toml (todos los bindings usan 60)
const RATE_LIMIT_PERIOD_SEC = 60;

// App Android (ANDROID_PETICIONES.md #3): UA identificativo + UUID v4 volátil que rota a
// medianoche de Madrid (no persistente, sin datos personales)
const APP_UA_PREFIX = 'MadMovil-Android/';
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface RateLimitOptions {
  // Restringe el límite a estos métodos HTTP (p. ej. solo POST para la creación de vaults)
  methods?: string[];
  // Binding del limitador a usar (por defecto el general de 60 req/min)
  binding?: 'RATE_LIMITER' | 'VAULT_CREATE_LIMITER';
  // Bypass del rate limit para el SSR de la propia web: header X-SSR-Key válido → no se
  // toca el binding (unidad no consumida). NUNCA activar en vault ni admin
  ssrBypass?: boolean;
}

/**
 * Id de dispositivo de la app Android: solo si el UA empieza por MadMovil-Android/ Y el
 * header X-Device-Id es un UUID v4 válido. Con cualquier otra combinación devuelve null
 * (la petición se limita por IP exactamente como hoy).
 */
function appDeviceId(c: Context<{ Bindings: Env }>): string | null {
  const ua = c.req.header('user-agent') ?? '';
  if (!ua.startsWith(APP_UA_PREFIX)) return null;
  const deviceId = c.req.header('x-device-id') ?? '';
  return UUID_V4_RE.test(deviceId) ? deviceId : null;
}

function rateLimitResponse(c: Context<{ Bindings: Env }>): Response {
  return c.json(
    {
      status: 'error',
      message: 'Demasiadas peticiones, inténtalo de nuevo más tarde',
      timestamp: new Date().toISOString(),
    },
    429,
    { 'Retry-After': String(RATE_LIMIT_PERIOD_SEC) },
  );
}

/**
 * Middleware de rate limiting vía bindings ratelimit (contador nativo de Cloudflare)
 * La clave base es "<contexto>:<ip>" → límite independiente por grupo de rutas e IP
 * Fail-open: si el binding no está configurado, la petición pasa (disponibilidad > protección)
 *
 * App Android (CGNAT): cientos de usuarios de móvil comparten IP pública, así que el límite
 * por IP les haría comerse 429 entre todos. Con UA de app + X-Device-Id válidos la petición
 * se limita por DISPOSITIVO (clave "<contexto>:dev:<uuid>", mismo 60/min que una IP hoy) más
 * un tope por IP holgado (600/min, binding RATE_LIMITER_APP_IP) porque la cabecera la pone
 * el cliente: rotar UUIDs no puede escalar más allá de ese tope. Solo en el binding general;
 * VAULT_CREATE_LIMITER sigue por IP siempre (más estricto, por diseño).
 *
 * @param context Prefijo que identifica el grupo de rutas en la clave del limitador
 */
export function rateLimitMiddleware(context: string, options: RateLimitOptions = {}) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    if (options.ssrBypass && options.binding !== 'VAULT_CREATE_LIMITER' && hasValidSsrKey(c)) {
      return next();
    }

    const limiter = options.binding ? c.env[options.binding] : c.env.RATE_LIMITER;
    if (!limiter) {
      return next();
    }

    if (options.methods && !options.methods.includes(c.req.method)) {
      return next();
    }

    const usesGeneralLimiter = options.binding === undefined || options.binding === 'RATE_LIMITER';
    const deviceId = usesGeneralLimiter ? appDeviceId(c) : null;
    if (deviceId !== null) {
      const device = await limiter.limit({ key: `${context}:dev:${deviceId}` });
      if (!device.success) {
        return rateLimitResponse(c);
      }
      // Tope por IP para peticiones de la app (fail-open si el binding aún no está desplegado)
      const appIpLimiter = c.env.RATE_LIMITER_APP_IP;
      if (appIpLimiter) {
        const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
        const appIp = await appIpLimiter.limit({ key: `${context}:appip:${ip}` });
        if (!appIp.success) {
          return rateLimitResponse(c);
        }
      }
      return next();
    }

    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    const { success } = await limiter.limit({ key: `${context}:${ip}` });
    if (!success) {
      return rateLimitResponse(c);
    }

    return next();
  };
}

/**
 * Bypass del rate limit para el SSR de madmovil_web (W1): sus fetch salen de pocas IPs
 * de colo de Cloudflare y compartían la clave grupo:ip consigo mismos (749 429 en 2 días).
 * Fail-closed: sin SSR_INTERNAL_KEY configurado no hay bypass; header ausente o incorrecto
 * = rate limit normal sin revelar la existencia del bypass. Nunca loguear el header
 */
function hasValidSsrKey(c: Context<{ Bindings: Env }>): boolean {
  const secret = c.env.SSR_INTERNAL_KEY;
  if (!secret) {
    return false;
  }
  const provided = c.req.header('X-SSR-Key');
  return provided !== undefined && secureEqual(provided, secret);
}
