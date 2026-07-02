import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { CallbackAuth } from '../../../src/card/callback-auth.js';
import type { CallbackKey } from '../../../src/card/callback-auth.js';

const cleanups: Array<() => Promise<void>> = [];

async function harness(opts: { now?: number; keys?: CallbackKey[] } = {}): Promise<{
  auth: CardSendAuth;
  nonceStore: CallbackNonceStore;
  dir: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-cardsend-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const nonceStore = new CallbackNonceStore(join(dir, 'nonces.json'));
  await nonceStore.load();
  const keys: CallbackKey[] = opts.keys ?? [{ version: 1, secret: 'app-secret-1' }];
  const auth = new CardSendAuth({
    keys,
    nonceStore,
    now: opts.now !== undefined ? () => opts.now! : undefined,
    createNonce: () => 'fixed-nonce',
  });
  return { auth, nonceStore, dir };
}

describe('CardSendAuth', () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('signs and verifies a card-send token', async () => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'choice_a',
      ttlMs: 60_000,
    });
    expect(token).toMatch(/^bridge_card\.v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(
      h.auth.verify(token, {
        resolvedScope: 'oc_chat1',
        chatId: 'oc_chat1',
        action: 'choice_a',
      }),
    ).toMatchObject({ ok: true });
  });

  it.each([
    ['scope', { resolvedScope: 'oc_other' }, 'scope-mismatch'],
    ['chatId', { chatId: 'oc_other' }, 'chatId-mismatch'],
    ['action', { action: 'other' }, 'action-mismatch'],
  ])('rejects mismatched %s', async (_label, override, expectedReason) => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'choice_a',
      ttlMs: 60_000,
    });
    expect(
      h.auth.verify(token, {
        resolvedScope: 'oc_chat1',
        chatId: 'oc_chat1',
        action: 'choice_a',
        ...override,
      }),
    ).toMatchObject({ ok: false, reason: expectedReason });
  });

  it('rejects expired tokens', async () => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'a',
      ttlMs: 60_000,
    });
    (h.auth as unknown as { _setNow: (fn: () => number) => void })._setNow(() => 1_100_000);
    expect(
      h.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }),
    ).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('rejects replayed nonce', async () => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'a',
      ttlMs: 60_000,
    });
    const expected = { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' };
    expect(h.auth.verify(token, expected).ok).toBe(true);
    expect(h.auth.verify(token, expected)).toMatchObject({ ok: false, reason: 'nonce-replay' });
  });

  it('rejects malformed tokens without consuming nonce', async () => {
    const h = await harness({ now: 1_000_000 });
    expect(h.auth.verify('not-a-token', { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'malformed' });
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    expect(h.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }).ok).toBe(true);
  });

  it('rejects unknown key version', async () => {
    const h = await harness({ now: 1_000_000, keys: [{ version: 1, secret: 's1' }] });
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    const h2 = await harness({ now: 1_000_000, keys: [{ version: 2, secret: 's2' }] });
    expect(h2.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'unknown-key' });
  });

  it('rejects bad signature', async () => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    const parts = token.split('.');
    const sig = parts[3]!;
    const flipped = sig.endsWith('A') ? sig.slice(0, -1) + 'B' : sig.slice(0, -1) + 'A';
    const tampered = [parts[0], parts[1], parts[2], flipped].join('.');
    expect(h.auth.verify(tampered, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('domain separation: rejects tokens signed by the other token type', async () => {
    const h = await harness({ now: 1_000_000 });
    // A bridge_cb.v1 token (signed by CallbackAuth with raw secret) must NOT
    // verify under CardSendAuth — the derived key differs, so even though the
    // prefix is bridge_cb.v1 (not bridge_card.v1), CardSendAuth.verify returns
    // malformed on the prefix mismatch BEFORE any signature check.
    const cbAuth = new CallbackAuth({
      keys: [{ version: 1, secret: 'app-secret-1' }],
      nonceStore: h.nonceStore,
      now: () => 1_000_000,
      createNonce: () => 'cb-nonce',
    });
    const cbToken = cbAuth.sign({
      runId: 'run-1',
      scope: 'oc_chat1',
      chatId: 'oc_chat1',
      operatorOpenId: 'ou_1',
      action: 'a',
      policyFingerprint: 'fp-1',
      ttlMs: 60_000,
    });
    expect(h.auth.verify(cbToken, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'malformed' });

    // Reverse: a bridge_card.v1 token must NOT verify under CallbackAuth.
    const cardToken = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'a',
      ttlMs: 60_000,
    });
    expect(
      cbAuth.verify(cardToken, {
        runId: 'run-1',
        scope: 'oc_chat1',
        chatId: 'oc_chat1',
        operatorOpenId: 'ou_1',
        action: 'a',
        policyFingerprint: 'fp-1',
      }),
    ).toMatchObject({ ok: false, reason: 'malformed' });
  });
});
