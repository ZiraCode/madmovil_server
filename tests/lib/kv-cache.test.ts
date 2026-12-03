import { describe, expect, it } from 'vitest';
import { createArtifactMemo, getCachedArtifact } from '../../src/lib/kv-cache';
import { CROSS_REQUEST_PROMISE_MESSAGE } from '../../src/lib/cross-request';
import { mockEnv, mockKV } from '../helpers/mock-kv';

// Guarda anti-zombi del runtime (hallazgo 2026-12-03): una promesa memoizada creada en una
// petición que terminó antes de resolverse ("This promise was created by a request that has
// since ended") nunca hace correr su .finally de limpieza, así que CADA petición posterior
// que la espere en ese isolate falla hasta su expulsión. getCachedArtifact la detecta,
// expulsa el memo y reintenta con una lectura fresca bajo la petición VIVA.
describe('getCachedArtifact: guarda anti-zombi del runtime (cross-request)', () => {
  it('una promesa memoizada zombi se expulsa y se reintenta con lectura KV fresca', async () => {
    const kv = mockKV();
    const env = mockEnv(kv);
    kv.set('artifact:x', JSON.stringify({ ok: true }));
    const memo = createArtifactMemo<{ ok: boolean }>('artifact:x', 60_000);

    const zombie: Promise<{ ok: boolean }> = Promise.reject(
      new Error(CROSS_REQUEST_PROMISE_MESSAGE),
    );
    zombie.catch(() => {}); // manejada: la produce el await de getCachedArtifact
    memo.entries.set(kv, { value: zombie, expiresAt: Date.now() + 60_000 });

    const value = await getCachedArtifact(env, memo, () => {
      throw new Error('el fetcher no debería correr: el valor está en KV');
    });

    expect(value).toEqual({ ok: true });
    // el memo quedó saneado con la promesa viva: la siguiente llamada resuelve sin fetcher
    expect(
      await getCachedArtifact(env, memo, () => {
        throw new Error('la segunda llamada sale del memo sano');
      }),
    ).toEqual({ ok: true });
  });

  it('un rechazo legítimo del memo se propaga sin confundirse con zombi', async () => {
    const kv = mockKV();
    const env = mockEnv(kv);
    const memo = createArtifactMemo<{ ok: boolean }>('artifact:y', 60_000);

    const legitFailure: Promise<{ ok: boolean }> = Promise.reject(new Error('fuente caída'));
    legitFailure.catch(() => {});
    memo.entries.set(kv, { value: legitFailure, expiresAt: Date.now() + 60_000 });

    await expect(
      getCachedArtifact(env, memo, () => {
        throw new Error('no llega a correrse');
      }),
    ).rejects.toThrow('fuente caída');
  });
});
