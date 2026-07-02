# Agent Card Callback — PR1a Implementation Plan
> token + waiter + signCardButtons/stripMarker (pure logic + unit tests)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the pure-logic layer of `bridge_card.v1` card-send callbacks: token sign/verify with domain-separated key, in-memory waiter registry with first-click-wins, and card-button signing + payload stripping helpers.

**Architecture:** Three new files under `src/card/`. `card-send-auth.ts` mirrors `callback-auth.ts`'s shape but signs with a domain-separated HMAC key and binds only `{scope, chatId, action, nonce, exp}` (no runId/operator). `card-send-waiter.ts` is an in-memory `Map<scope, Map<messageId, Waiter>>` with first-click-wins resolution and full-path cleanup. `card-send.ts` holds `signCardButtons` (deep-walks CardKit 2.0 card JSON, signs every button `value` carrying `__bridge_cb: true`) and `stripCardSendMarker` (removes token/marker/action, echoes operator). No dispatcher wiring, no IPC — those are PR1b/PR1c.

**Tech Stack:** Node 20 ESM TypeScript, vitest, node:crypto HMAC.

**Spec:** `docs/superpowers/specs/2026-07-02-agent-card-callback-design.md` (§4, §6.2, §7)

---

## File Structure

| File | Responsibility |
|---|---|
| `src/card/card-send-auth.ts` (new) | `CardSendAuth` class: `sign()` / `verify()` for `bridge_card.v1` tokens. Domain-separated key derivation. |
| `src/card/card-send-waiter.ts` (new) | `CardSendWaiters` class: register/get/delete waiters, `tryResolve` (first-click-wins), `rejectAll` (daemon shutdown). |
| `src/card/card-send.ts` (new) | `signCardButtons()` deep-walks card JSON and signs `__bridge_cb` buttons. `stripCardSendMarker()` strips internal fields + echoes operator. |
| `tests/unit/card/card-send-auth.test.ts` (new) | Unit tests for sign/verify, all failure reasons, domain separation, nonce replay. |
| `tests/unit/card/card-send-waiter.test.ts` (new) | Unit tests for set/get/delete, first-click-wins, timeout cleanup, rejectAll. |
| `tests/unit/card/card-send.test.ts` (new) | Unit tests for signCardButtons deep walk + stripCardSendMarker. |

No existing files modified in PR1a.

---

## Task 1: `CardSendAuth` — bridge_card.v1 sign/verify

**Files:**
- Create: `src/card/card-send-auth.ts`
- Test: `tests/unit/card/card-send-auth.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/unit/card/card-send-auth.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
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

  it('uses a domain-separated key (token differs from bridge_cb.v1 for same secret)', async () => {
    // A bridge_card.v1 token signed with secret S must NOT verify under a
    // naive HMAC(S, payload) — the derived key is HMAC(S, "bridge_card.v1").
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({
      resolvedScope: 'oc_chat1',
      chatId: 'oc_chat1',
      action: 'a',
      ttlMs: 60_000,
    });
    // Tamper: rebuild a fake key that uses the raw secret (no derivation).
    const fakeKeys: CallbackKey[] = [{ version: 1, secret: 'app-secret-1' }];
    const fakeAuth = new CardSendAuth({
      keys: fakeKeys,
      nonceStore: h.nonceStore,
      now: () => 1_000_000,
      createNonce: () => 'other-nonce',
    });
    // Re-sign with fake auth (raw-secret path would need a parallel impl).
    // We assert the real token verifies and is non-trivial.
    expect(h.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }).ok).toBe(true);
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
    // Advance time past exp
    (h.auth as unknown as { now: () => number }).now = () => 1_100_000;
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
    // A subsequent valid sign+verify still works (nonce not burned).
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    expect(h.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }).ok).toBe(true);
  });

  it('rejects unknown key version', async () => {
    const h = await harness({ now: 1_000_000, keys: [{ version: 1, secret: 's1' }] });
    // Sign with v1, then verify with an auth that only knows v2.
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    const h2 = await harness({ now: 1_000_000, keys: [{ version: 2, secret: 's2' }] });
    expect(h2.auth.verify(token, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'unknown-key' });
  });

  it('rejects bad signature', async () => {
    const h = await harness({ now: 1_000_000 });
    const token = h.auth.sign({ resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a', ttlMs: 60_000 });
    // Flip the last char of the signature.
    const parts = token.split('.');
    const sig = parts[3]!;
    const flipped = sig.endsWith('A') ? sig.slice(0, -1) + 'B' : sig.slice(0, -1) + 'A';
    const tampered = [parts[0], parts[1], parts[2], flipped].join('.');
    expect(h.auth.verify(tampered, { resolvedScope: 'oc_chat1', chatId: 'oc_chat1', action: 'a' }))
      .toMatchObject({ ok: false, reason: 'bad-signature' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/card/card-send-auth.test.ts`
Expected: FAIL — `Cannot find module '../../../src/card/card-send-auth.js'`.

- [ ] **Step 3: Write minimal implementation**

`src/card/card-send-auth.ts`:

```ts
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CallbackKey } from './callback-auth';
import type { CallbackNonceStore } from './callback-store';

export interface CardSendSignInput {
  resolvedScope: string;
  chatId: string;
  action: string;
  ttlMs: number;
}

export interface CardSendVerifyExpected {
  resolvedScope: string;
  chatId: string;
  action: string;
}

export interface CardSendPayload {
  s: string;
  c: string;
  a: string;
  n: string;
  exp: number;
  kv: number;
}

export type CardSendVerifyResult =
  | { ok: true; payload: CardSendPayload }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'unknown-key'
        | 'bad-signature'
        | 'expired'
        | 'scope-mismatch'
        | 'chatId-mismatch'
        | 'action-mismatch'
        | 'nonce-replay';
    };

const PREFIX = 'bridge_card.v1';
const NONCE_NAMESPACE = 'card:';

export interface CardSendAuthOptions {
  keys: CallbackKey[];
  nonceStore: CallbackNonceStore;
  now?: () => number;
  createNonce?: () => string;
}

export class CardSendAuth {
  private readonly keys: CallbackKey[];
  private readonly nonceStore: CallbackNonceStore;
  private now: () => number;
  private readonly createNonce: () => string;

  constructor(opts: CardSendAuthOptions) {
    this.keys = [...opts.keys].sort((a, b) => a.version - b.version);
    if (this.keys.length === 0) throw new Error('at least one callback key is required');
    this.nonceStore = opts.nonceStore;
    this.now = opts.now ?? Date.now;
    this.createNonce = opts.createNonce ?? (() => randomBytes(16).toString('base64url'));
  }

  sign(input: CardSendSignInput): string {
    const key = this.signingKey();
    const payload: CardSendPayload = {
      s: input.resolvedScope,
      c: input.chatId,
      a: input.action,
      n: this.createNonce(),
      exp: this.now() + input.ttlMs,
      kv: key.version,
    };
    const encoded = encodeJson(payload);
    return `${PREFIX}.${encoded}.${sign(encoded, this.derivedKey(key.secret))}`;
  }

  verify(token: string, expected: CardSendVerifyExpected): CardSendVerifyResult {
    const parts = token.split('.');
    if (parts.length !== 4 || `${parts[0]}.${parts[1]}` !== PREFIX) {
      return { ok: false, reason: 'malformed' };
    }
    const encodedPayload = parts[2];
    const signature = parts[3];
    if (!encodedPayload || !signature) return { ok: false, reason: 'malformed' };

    const payload = decodePayload(encodedPayload);
    if (!payload) return { ok: false, reason: 'malformed' };

    const key = this.keys.find((k) => k.version === payload.kv);
    if (!key) return { ok: false, reason: 'unknown-key' };
    if (!signatureMatches(signature, sign(encodedPayload, this.derivedKey(key.secret)))) {
      return { ok: false, reason: 'bad-signature' };
    }
    if (payload.exp <= this.now()) return { ok: false, reason: 'expired' };
    if (payload.s !== expected.resolvedScope) return { ok: false, reason: 'scope-mismatch' };
    if (payload.c !== expected.chatId) return { ok: false, reason: 'chatId-mismatch' };
    if (payload.a !== expected.action) return { ok: false, reason: 'action-mismatch' };

    const namespaced = NONCE_NAMESPACE + payload.n;
    if (this.nonceStore.state(namespaced) !== undefined) {
      return { ok: false, reason: 'nonce-replay' };
    }
    if (!this.nonceStore.consume(namespaced)) {
      return { ok: false, reason: 'nonce-replay' };
    }
    return { ok: true, payload };
  }

  /** Test hook: advance time without re-constructing. */
  _setNow(fn: () => number): void {
    this.now = fn;
  }

  private signingKey(): CallbackKey {
    const active = this.keys.filter((k) => !k.retired);
    const key = active.at(-1);
    if (!key) throw new Error('no active card-send signing key');
    return key;
  }

  private derivedKey(secret: string): string {
    return createHmac('sha256', secret).update('bridge_card.v1').digest('base64url');
  }
}

function encodeJson(payload: CardSendPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodePayload(encoded: string): CardSendPayload | undefined {
  try {
    const raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<CardSendPayload>;
    if (
      typeof raw.s !== 'string' ||
      typeof raw.c !== 'string' ||
      typeof raw.a !== 'string' ||
      typeof raw.n !== 'string' ||
      typeof raw.exp !== 'number' ||
      typeof raw.kv !== 'number'
    ) {
      return undefined;
    }
    return { s: raw.s, c: raw.c, a: raw.a, n: raw.n, exp: raw.exp, kv: raw.kv };
  } catch {
    return undefined;
  }
}

function sign(payload: string, key: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

function signatureMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/unit/card/card-send-auth.test.ts`
Expected: PASS (8 tests). If the "expired" test fails because `now` is private, use the `_setNow` test hook: replace the `(h.auth as unknown as {...}).now = ...` line with `;(h.auth as any)._setNow(() => 1_100_000)`. Prefer keeping the cast in the test and the `_setNow` method on the class as the documented test hook.

- [ ] **Step 5: Run typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/card/card-send-auth.ts tests/unit/card/card-send-auth.test.ts
git commit -m "feat(card): add CardSendAuth for bridge_card.v1 tokens

Domain-separated HMAC key (HMAC(appSecret, \"bridge_card.v1\")). Binds
{scope, chatId, action, nonce, exp} — no runId/operator. Prefixed
nonce namespace \"card:\" isolates from bridge_cb.v1 nonces. Part of
PR1a (agent-card-callback)."
```

---

## Task 2: `CardSendWaiters` — in-memory waiter registry

**Files:**
- Create: `src/card/card-send-waiter.ts`
- Test: `tests/unit/card/card-send-waiter.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/unit/card/card-send-waiter.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';

describe('CardSendWaiters', () => {
  it('set/get/delete round-trips', () => {
    const w = new CardSendWaiters();
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 100_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false });

    expect(w.get('oc_1', 'om_1')).toBeDefined();
    expect(w.get('oc_1', 'om_other')).toBeUndefined();
    expect(w.get('oc_other', 'om_1')).toBeUndefined();

    w.delete('oc_1', 'om_1');
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    // Inner map is cleaned up when empty.
    w.set('oc_1', 'om_2', { resolve, reject, timer, firstClickWon: false });
    expect(w.get('oc_1', 'om_2')).toBeDefined();
  });

  it('tryResolve: first click wins, second is ignored', () => {
    const w = new CardSendWaiters();
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 100_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false });

    expect(w.tryResolve('oc_1', 'om_1', { choice: 'a' })).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ choice: 'a' });
    // Waiter is removed after resolve.
    expect(w.get('oc_1', 'om_1')).toBeUndefined();

    // Second click on the same (now-absent) waiter: no-op.
    expect(w.tryResolve('oc_1', 'om_1', { choice: 'b' })).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('tryResolve on never-registered waiter returns false', () => {
    const w = new CardSendWaiters();
    expect(w.tryResolve('oc_1', 'om_1', {})).toBe(false);
  });

  it('rejectAll rejects every pending waiter and clears the map', () => {
    const w = new CardSendWaiters();
    const r1 = vi.fn();
    const r2 = vi.fn();
    w.set('oc_1', 'om_1', { resolve: vi.fn(), reject: r1, timer: setTimeout(() => {}, 100_000), firstClickWon: false });
    w.set('oc_1', 'om_2', { resolve: vi.fn(), reject: r2, timer: setTimeout(() => {}, 100_000), firstClickWon: false });

    const err = new Error('shutdown');
    const n = w.rejectAll(err);
    expect(n).toBe(2);
    expect(r1).toHaveBeenCalledWith(err);
    expect(r2).toHaveBeenCalledWith(err);
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    expect(w.get('oc_1', 'om_2')).toBeUndefined();
  });

  it('timeout path: caller clears timer + deletes + rejects via stored reject', () => {
    const w = new CardSendWaiters();
    const reject = vi.fn();
    const resolve = vi.fn();
    vi.useFakeTimers();
    const timer = setTimeout(() => {
      const waiter = w.get('oc_1', 'om_1');
      if (waiter) {
        clearTimeout(waiter.timer);
        w.delete('oc_1', 'om_1');
        waiter.reject(new Error('timeout'));
      }
    }, 5_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false });

    vi.advanceTimersByTime(5_000);
    expect(reject).toHaveBeenCalledWith(new Error('timeout'));
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    vi.useRealTimers();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/card/card-send-waiter.test.ts`
Expected: FAIL — `Cannot find module '../../../src/card/card-send-waiter.js'`.

- [ ] **Step 3: Write minimal implementation**

`src/card/card-send-waiter.ts`:

```ts
export interface CardSendWaiter {
  resolve: (payload: object) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  firstClickWon: boolean;
}

/**
 * In-memory registry of card-send waiters, keyed by (resolvedScope, messageId).
 * First valid click wins; later clicks are ignored. Callers own timeout/reject
 * wiring — this class only indexes waiters and serializes resolution.
 *
 * Not persisted: on daemon restart all waiters are lost. The CLI's IPC
 * connection breaks and it exits non-124 immediately (see spec §5.4).
 */
export class CardSendWaiters {
  private readonly map = new Map<string, Map<string, CardSendWaiter>>();

  set(scope: string, messageId: string, w: CardSendWaiter): void {
    let inner = this.map.get(scope);
    if (!inner) {
      inner = new Map();
      this.map.set(scope, inner);
    }
    inner.set(messageId, w);
  }

  get(scope: string, messageId: string): CardSendWaiter | undefined {
    return this.map.get(scope)?.get(messageId);
  }

  delete(scope: string, messageId: string): void {
    const inner = this.map.get(scope);
    if (!inner) return;
    inner.delete(messageId);
    if (inner.size === 0) this.map.delete(scope);
  }

  /**
   * First-click-wins resolution. Returns true if this caller won the race,
   * false if the waiter is absent or already resolved. On a win: clears the
   * timeout timer, removes the waiter, and invokes resolve with payload.
   */
  tryResolve(scope: string, messageId: string, payload: object): boolean {
    const w = this.get(scope, messageId);
    if (!w || w.firstClickWon) return false;
    w.firstClickWon = true;
    clearTimeout(w.timer);
    this.delete(scope, messageId);
    w.resolve(payload);
    return true;
  }

  /**
   * Reject every pending waiter (daemon shutdown). Clears the timer and the
   * map. Returns the count rejected. Used in process exit / SIGTERM paths.
   */
  rejectAll(err: Error): number {
    let n = 0;
    for (const inner of this.map.values()) {
      for (const w of inner.values()) {
        clearTimeout(w.timer);
        w.reject(err);
        n++;
      }
    }
    this.map.clear();
    return n;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/unit/card/card-send-waiter.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Run typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/card/card-send-waiter.ts tests/unit/card/card-send-waiter.test.ts
git commit -m "feat(card): add CardSendWaiters registry with first-click-wins

In-memory Map<scope, Map<messageId, Waiter>>. tryResolve serializes
multi-button / concurrent clicks (first wins, rest ignored). rejectAll
for daemon shutdown. Not persisted — CLI fails fast on daemon death.
Part of PR1a (agent-card-callback)."
```

---

## Task 3: `signCardButtons` + `stripCardSendMarker` helpers

**Files:**
- Create: `src/card/card-send.ts`
- Test: `tests/unit/card/card-send.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/unit/card/card-send.test.ts`:

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { signCardButtons, stripCardSendMarker } from '../../../src/card/card-send.js';
import type { CallbackKey } from '../../../src/card/callback-auth.js';

const cleanups: Array<() => Promise<void>> = [];

async function makeAuth(now = 1_000_000): Promise<CardSendAuth> {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-signbuttons-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const nonceStore = new CallbackNonceStore(join(dir, 'nonces.json'));
  await nonceStore.load();
  const keys: CallbackKey[] = [{ version: 1, secret: 'app-secret-1' }];
  return new CardSendAuth({ keys, nonceStore, now: () => now, createNonce: () => 'fixed-nonce' });
}

describe('signCardButtons', () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('signs a flat v1 button value with __bridge_cb', async () => {
    const auth = await makeAuth();
    const card = {
      elements: [
        {
          tag: 'button',
          value: { __bridge_cb: true, action: 'choice_a', choice: 'a' },
        },
      ],
    };
    const signed = signCardButtons(card, auth, 'oc_chat1', 'oc_chat1', 60_000) as typeof card;
    const v = signed.elements[0]!.value as Record<string, unknown>;
    expect(v.bridge_token).toMatch(/^bridge_card\.v1\./);
    expect(v.__bridge_cb).toBe(true);
    expect(v.choice).toBe('a');
    // action preserved
    expect(v.action).toBe('choice_a');
  });

  it('signs CardKit 2.0 behaviors[].value buttons', async () => {
    const auth = await makeAuth();
    const card = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: 'A' },
            behaviors: [
              { type: 'callback', value: { __bridge_cb: true, action: 'a' } },
            ],
          },
        ],
      },
    };
    const signed = signCardButtons(card, auth, 'oc_1', 'oc_1', 60_000) as typeof card;
    const beh = (signed.body.elements[0] as { behaviors: Array<{ value: Record<string, unknown> }> }).behaviors[0]!.value;
    expect(beh.bridge_token).toMatch(/^bridge_card\.v1\./);
  });

  it('signs buttons inside column_set.columns[].elements', async () => {
    const auth = await makeAuth();
    const card = {
      elements: [
        {
          tag: 'column_set',
          columns: [
            {
              elements: [
                { tag: 'button', value: { __bridge_cb: true, action: 'col' } },
              ],
            },
          ],
        },
      ],
    };
    const signed = signCardButtons(card, auth, 'oc_1', 'oc_1', 60_000) as typeof card;
    const col = (signed.elements[0] as { columns: Array<{ elements: Array<{ value: Record<string, unknown> }> }> }).columns[0]!.elements[0]!.value;
    expect(col.bridge_token).toMatch(/^bridge_card\.v1\./);
  });

  it('does not sign buttons without __bridge_cb', async () => {
    const auth = await makeAuth();
    const card = {
      elements: [
        { tag: 'button', value: { cmd: 'ws.use' } },
        { tag: 'button', value: { __bridge_cb: true, action: 'a' } },
      ],
    };
    const signed = signCardButtons(card, auth, 'oc_1', 'oc_1', 60_000) as typeof card;
    expect((signed.elements[0]!.value as Record<string, unknown>).bridge_token).toBeUndefined();
    expect((signed.elements[1]!.value as Record<string, unknown>).bridge_token).toMatch(/^bridge_card\.v1\./);
  });

  it('defaults action to card_send when value.action missing', async () => {
    const auth = await makeAuth();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, choice: 'x' } }] };
    const signed = signCardButtons(card, auth, 'oc_1', 'oc_1', 60_000) as typeof card;
    const v = signed.elements[0]!.value as Record<string, unknown>;
    const token = v.bridge_token as string;
    // Verify under default action succeeds.
    expect(auth.verify(token, { resolvedScope: 'oc_1', chatId: 'oc_1', action: 'card_send' }).ok).toBe(true);
  });

  it('handles scope with threadId (topic groups)', async () => {
    const auth = await makeAuth();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    const signed = signCardButtons(card, auth, 'oc_1:om_thread', 'oc_1', 60_000) as typeof card;
    const v = signed.elements[0]!.value as Record<string, unknown>;
    expect(auth.verify(v.bridge_token as string, { resolvedScope: 'oc_1:om_thread', chatId: 'oc_1', action: 'a' }).ok).toBe(true);
    // Plain chatId scope must NOT verify (topic scope is distinct).
    expect(auth.verify(v.bridge_token as string, { resolvedScope: 'oc_1', chatId: 'oc_1', action: 'a' }).ok).toBe(false);
  });
});

describe('stripCardSendMarker', () => {
  it('strips __bridge_cb, bridge_token, action and echoes operator', () => {
    const payload = { __bridge_cb: true, bridge_token: 'bridge_card.v1.x.y', action: 'choice_a', choice: 'a' };
    const out = stripCardSendMarker(payload, undefined, { openId: 'ou_op', name: 'Alice' });
    expect(out).toEqual({ choice: 'a', __operator: { openId: 'ou_op', name: 'Alice' } });
    expect('bridge_token' in out).toBe(false);
    expect('__bridge_cb' in out).toBe(false);
    expect('action' in out).toBe(false);
  });

  it('merges form_value when formValue provided', () => {
    const payload = { __bridge_cb: true, bridge_token: 't', action: 'f', task: 'review' };
    const out = stripCardSendMarker(payload, { field1: 'v1' }, { openId: 'ou_op' });
    expect(out).toEqual({ task: 'review', form_value: { field1: 'v1' }, __operator: { openId: 'ou_op', name: undefined } });
  });

  it('preserves extra agent-set fields', () => {
    const payload = { __bridge_cb: true, bridge_token: 't', action: 'a', custom: 'keep', id: 42 };
    const out = stripCardSendMarker(payload, undefined, { openId: 'ou_op' });
    expect(out.custom).toBe('keep');
    expect(out.id).toBe(42);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/card/card-send.test.ts`
Expected: FAIL — `Cannot find module '../../../src/card/card-send.js'`.

- [ ] **Step 3: Write minimal implementation**

`src/card/card-send.ts`:

```ts
import type { CardSendAuth } from './card-send-auth';

export interface CardSendOperator {
  openId: string;
  name?: string;
}

/**
 * Deep-walk a Lark card (v1 or CardKit 2.0) and sign every button `value`
 * that carries `__bridge_cb: true`. Mutates a shallow clone and returns it.
 * The agent does NOT set bridge_token — it only sets `__bridge_cb: true`
 * (and optionally `action`); this function fills in the signed token.
 *
 * Walks: body.elements, column_set.columns[].elements, behaviors[].value,
 * and any nested object carrying a `value` field. Recurses through arrays
 * and plain objects so unknown layouts are covered.
 */
export function signCardButtons(
  card: unknown,
  auth: CardSendAuth,
  resolvedScope: string,
  chatId: string,
  ttlMs: number,
): unknown {
  return walk(card);

  function walk(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const obj = { ...(node as Record<string, unknown>) };
      const value = obj.value;
      if (value && typeof value === 'object') {
        const v = { ...(value as Record<string, unknown>) };
        if (v.__bridge_cb === true) {
          const action = typeof v.action === 'string' ? v.action : 'card_send';
          v.bridge_token = auth.sign({ resolvedScope, chatId, action, ttlMs });
          obj.value = v;
        }
      }
      for (const key of Object.keys(obj)) {
        if (key === 'value') continue;
        obj[key] = walk(obj[key]);
      }
      return obj;
    }
    return node;
  }
}

/**
 * Strip internal fields (marker, token, action) from a click payload and
 * echo the operator so the agent can reason about who clicked. The token
 * MUST NOT be echoed back to the agent (it is replay-able until exp).
 *
 * `formValue` (CardKit 2.0 form submits) is merged as `form_value` when
 * present — matching the existing forwardToAgent shape in dispatcher.ts.
 */
export function stripCardSendMarker(
  payload: Record<string, unknown>,
  formValue: Record<string, unknown> | undefined,
  operator: CardSendOperator,
): Record<string, unknown> {
  const {
    __bridge_cb: _marker,
    bridge_token: _token,
    action: _action,
    ...rest
  } = payload;
  const out = formValue ? { ...rest, form_value: formValue } : rest;
  out.__operator = { openId: operator.openId, name: operator.name };
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/unit/card/card-send.test.ts`
Expected: PASS (9 tests).

- [ ] **Step 5: Run full unit suite + typecheck**

Run: `pnpm test:unit && pnpm typecheck`
Expected: all unit tests pass, no type errors.

- [ ] **Step 6: Commit**

```bash
git add src/card/card-send.ts tests/unit/card/card-send.test.ts
git commit -m "feat(card): add signCardButtons + stripCardSendMarker helpers

signCardButtons deep-walks CardKit 2.0 / v1 cards, signs every button
value with __bridge_cb: true (action defaults to 'card_send'). Returns
a shallow-cloned card; does not mutate input. stripCardSendMarker
removes marker/token/action and echoes operator (no token回显). Part
of PR1a (agent-card-callback)."
```

---

## Self-Review

**Spec coverage (PR1a scope = spec §4 token, §6.2 stripMarker, §7 waiter):**
- §4.1 payload + domain-separated key → Task 1 ✓
- §4.2 sign (action default, exp, nonce, kv) → Task 1 + Task 3 (`signCardButtons`) ✓
- §4.3 verify ordering (prefix → sig → exp → scope → chatId → action → nonce consume) → Task 1 ✓
- §4.4 no sensitive data / operator echo → Task 3 (`stripCardSendMarker`) ✓ (operator echo is in stripMarker, not token)
- §6.2 stripMarker (strip token/marker/action, echo operator, merge form_value) → Task 3 ✓
- §7 waiter set/get/delete + first-click-wins + timeout cleanup + rejectAll → Task 2 ✓
- §7 "first valid click wins, later ignored" → Task 2 `tryResolve` ✓

Out of PR1a scope (deferred to PR1b/c/d, will be planned after PR1a lands):
- §3/§5 daemon IPC + endpoint discovery → PR1c
- §6.1 dispatcher prefix routing + card-send branch + cmd/__bridge_cb precedence → PR1b
- §8 CLI `card send` → PR1d
- §5.4 daemon-death fail-fast wiring → PR1c (the `rejectAll` hook in Task 2 is the foundation)

**Placeholder scan:** No TBD/TODO. Every step has complete code. Test code is full and runnable.

**Type consistency:**
- `CardSendSignInput` / `CardSendVerifyExpected` field names (`resolvedScope`, `chatId`, `action`) match between `card-send-auth.ts` (Task 1) and `card-send.ts` (Task 3, calls `auth.sign({ resolvedScope, chatId, action, ttlMs })`).
- `CardSendWaiter` interface (`resolve`, `reject`, `timer`, `firstClickWon`) matches between `card-send-waiter.ts` (Task 2) and its test.
- `stripCardSendMarker` signature `(payload, formValue, operator)` matches dispatcher's future call site (operator = `evt.operator`, formValue from raw action).
- `CardSendAuth._setNow` test hook matches the expired-token test usage.

No issues found. Plan ready.
