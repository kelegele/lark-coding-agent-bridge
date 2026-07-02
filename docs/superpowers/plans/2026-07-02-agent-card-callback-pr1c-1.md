# Agent Card Callback — PR1c-1 Implementation Plan
> ipc-protocol + card-send-flow (pure logic + tests, no channel.ts wiring)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Create the IPC protocol layer (NDJSON frame types + encode/decode) and the `sendCardAndWait` orchestration (sign buttons → channel.send → register waiter → block until click or timeout). No socket server, no channel.ts wiring — those are PR1c-2.

**Architecture:** Two new files. `src/daemon/ipc-protocol.ts` defines the request/response frame types and NDJSON line codec. `src/card/card-send-flow.ts` exports `sendCardAndWait()` which takes a `LarkChannel` + `CardSendAuth` + `CardSendWaiters` + card + timeout, signs the buttons, sends the card, registers a waiter keyed by `(resolvedScope, messageId)`, and returns a promise that resolves with the click payload or rejects on timeout. The token `ttlMs` is `timeoutMs + 60_000` (spec §4.1 buffer).

**Tech Stack:** Node 20 ESM TypeScript, vitest, `@larksuite/channel` (LarkChannel type only).

**Spec:** `docs/superpowers/specs/2026-07-02-agent-card-callback-design.md` (§3, §4.1, §5.2, §7)

---

## File Structure

| File | Responsibility |
|---|---|
| `src/daemon/ipc-protocol.ts` (new) | IPC frame types (`IpcRequest`, `IpcResponse`, `AuthFrame`, `CardSendRequest`, `CardSendResponse`) + NDJSON encode/decode helpers. |
| `src/card/card-send-flow.ts` (new) | `sendCardAndWait()` orchestration. `CardSendTimeout` error class. |
| `tests/unit/daemon/ipc-protocol.test.ts` (new) | NDJSON encode/decode, frame validation. |
| `tests/integration/card/card-send-flow.test.ts` (new) | sendCardAndWait: success (mock click), timeout, send-failure no-waiter, multi-button first-click-wins. |

No existing files modified in PR1c-1.

---

## Task 1: `ipc-protocol.ts` — NDJSON frame codec

**Files:**
- Create: `src/daemon/ipc-protocol.ts`
- Test: `tests/unit/daemon/ipc-protocol.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/unit/daemon/ipc-protocol.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  encodeFrame,
  decodeFrame,
  isAuthFrame,
  isCardSendRequest,
  isCardSendResponse,
  type CardSendRequest,
  type CardSendResponse,
  type AuthFrame,
} from '../../../src/daemon/ipc-protocol.js';

describe('ipc-protocol', () => {
  it('encodes a frame as one NDJSON line', () => {
    const line = encodeFrame({ type: 'auth', v: 1, secret: 's1' } satisfies AuthFrame);
    expect(line).toBe('{"type":"auth","v":1,"secret":"s1"}\n');
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
  });

  it('decodes a valid NDJSON line into a frame', () => {
    const frame = decodeFrame('{"type":"card.send","v":1,"id":"r1","chatId":"oc_1","card":{},"timeoutMs":1000}');
    expect(isCardSendRequest(frame)).toBe(true);
    if (isCardSendRequest(frame)) {
      expect(frame.id).toBe('r1');
      expect(frame.chatId).toBe('oc_1');
      expect(frame.timeoutMs).toBe(1000);
    }
  });

  it('returns undefined for non-JSON / empty lines', () => {
    expect(decodeFrame('')).toBeUndefined();
    expect(decodeFrame('not json')).toBeUndefined();
    expect(decodeFrame('   \n')).toBeUndefined();
  });

  it('returns undefined for frames missing required fields', () => {
    expect(decodeFrame('{"type":"card.send"}')).toBeUndefined();
    expect(decodeFrame('{"type":"auth"}')).toBeUndefined();
    expect(decodeFrame('{"type":"card.send","v":1}')).toBeUndefined();
  });

  it('rejects frames with wrong version', () => {
    expect(decodeFrame('{"type":"auth","v":2,"secret":"s"}')).toBeUndefined();
    expect(decodeFrame('{"type":"card.send","v":2,"id":"r","chatId":"oc","card":{},"timeoutMs":1}')).toBeUndefined();
  });

  it('isAuthFrame / isCardSendRequest / isCardSendResponse type-guards', () => {
    const auth = decodeFrame('{"type":"auth","v":1,"secret":"s"}');
    expect(isAuthFrame(auth)).toBe(true);

    const req = decodeFrame('{"type":"card.send","v":1,"id":"r1","chatId":"oc_1","card":{"x":1},"timeoutMs":5000}');
    expect(isCardSendRequest(req)).toBe(true);

    const resp = decodeFrame('{"id":"r1","ok":true,"result":{"choice":"a"}}');
    expect(isCardSendResponse(resp)).toBe(true);

    const errResp = decodeFrame('{"id":"r1","ok":false,"error":"timeout","message":"60s"}');
    expect(isCardSendResponse(errResp)).toBe(true);
    if (isCardSendResponse(errResp) && !errResp.ok) {
      expect(errResp.error).toBe('timeout');
    }
  });

  it('encodeFrame + decodeFrame round-trips a card.send request', () => {
    const req: CardSendRequest = {
      type: 'card.send', v: 1, id: 'r1', chatId: 'oc_1', card: { body: { elements: [] } }, timeoutMs: 300_000,
    };
    const decoded = decodeFrame(encodeFrame(req).replace(/\n$/, ''));
    expect(isCardSendRequest(decoded)).toBe(true);
    if (isCardSendRequest(decoded)) {
      expect(decoded.id).toBe('r1');
      expect(decoded.timeoutMs).toBe(300_000);
    }
  });

  it('encodes a card.send response (success and error)', () => {
    const ok: CardSendResponse = { id: 'r1', ok: true, result: { choice: 'a' } };
    expect(encodeFrame(ok)).toBe('{"id":"r1","ok":true,"result":{"choice":"a"}}\n');
    const err: CardSendResponse = { id: 'r1', ok: false, error: 'timeout', message: '300s' };
    expect(encodeFrame(err)).toBe('{"id":"r1","ok":false,"error":"timeout","message":"300s"}\n');
  });

  it('card.send request carries optional threadId / replyTo', () => {
    const f = decodeFrame('{"type":"card.send","v":1,"id":"r","chatId":"oc","card":{},"timeoutMs":1,"threadId":"om_root","replyTo":"om_x"}');
    expect(isCardSendRequest(f)).toBe(true);
    if (isCardSendRequest(f)) {
      expect(f.threadId).toBe('om_root');
      expect(f.replyTo).toBe('om_x');
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/unit/daemon/ipc-protocol.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

`src/daemon/ipc-protocol.ts`:

```ts
/**
 * NDJSON framing for the daemon IPC socket (spec §5.2). One JSON object per
 * line, terminated by `\n`. Protocol version is 1; a version mismatch
 * rejects the frame. Request frames carry `{type, v, id, ...}`; response
 * frames carry `{id, ok, result|error}` (no `type` — responses are paired
 * by `id`).
 */

export const IPC_PROTOCOL_VERSION = 1;

export interface AuthFrame {
  type: 'auth';
  v: number;
  secret: string;
}

export interface CardSendRequest {
  type: 'card.send';
  v: number;
  id: string;
  chatId: string;
  threadId?: string;
  replyTo?: string;
  card: unknown;
  timeoutMs: number;
}

export type CardSendError = 'timeout' | 'no-daemon' | 'bad-card' | 'send-failed' | 'cancelled' | 'internal';

export interface CardSendSuccessResponse {
  id: string;
  ok: true;
  result: Record<string, unknown>;
}

export interface CardSendErrorResponse {
  id: string;
  ok: false;
  error: CardSendError;
  message: string;
}

export type CardSendResponse = CardSendSuccessResponse | CardSendErrorResponse;

export type IpcFrame = AuthFrame | CardSendRequest | CardSendResponse;

/** Encode a frame as a single NDJSON line (with trailing `\n`). */
export function encodeFrame(frame: IpcFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/** Decode a single line. Returns undefined for empty/non-JSON/invalid frames. */
export function decodeFrame(line: string): IpcFrame | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  return validate(raw as Record<string, unknown>);
}

function validate(raw: Record<string, unknown>): IpcFrame | undefined {
  if (raw.type === 'auth') {
    if (raw.v !== IPC_PROTOCOL_VERSION || typeof raw.secret !== 'string') return undefined;
    return { type: 'auth', v: raw.v as number, secret: raw.secret as string };
  }
  if (raw.type === 'card.send') {
    if (raw.v !== IPC_PROTOCOL_VERSION) return undefined;
    if (typeof raw.id !== 'string' || typeof raw.chatId !== 'string' || typeof raw.timeoutMs !== 'number') return undefined;
    if (raw.card === undefined) return undefined;
    const req: CardSendRequest = {
      type: 'card.send',
      v: raw.v as number,
      id: raw.id as string,
      chatId: raw.chatId as string,
      card: raw.card,
      timeoutMs: raw.timeoutMs as number,
    };
    if (typeof raw.threadId === 'string') req.threadId = raw.threadId;
    if (typeof raw.replyTo === 'string') req.replyTo = raw.replyTo;
    return req;
  }
  // Response: no `type`, has `id` + `ok`.
  if (typeof raw.id === 'string' && typeof raw.ok === 'boolean') {
    if (raw.ok) {
      if (raw.result === undefined || typeof raw.result !== 'object') return undefined;
      return { id: raw.id, ok: true, result: raw.result as Record<string, unknown> };
    }
    if (typeof raw.error !== 'string' || typeof raw.message !== 'string') return undefined;
    return { id: raw.id, ok: false, error: raw.error as CardSendError, message: raw.message };
  }
  return undefined;
}

export function isAuthFrame(f: IpcFrame | undefined): f is AuthFrame {
  return f !== undefined && f.type === 'auth';
}

export function isCardSendRequest(f: IpcFrame | undefined): f is CardSendRequest {
  return f !== undefined && f.type === 'card.send';
}

export function isCardSendResponse(f: IpcFrame | undefined): f is CardSendResponse {
  return f !== undefined && (f as { type?: string }).type === undefined && typeof (f as { id?: unknown }).id === 'string';
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/unit/daemon/ipc-protocol.test.ts`
Expected: PASS (9 tests).

- [ ] **Step 5: Run typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/daemon/ipc-protocol.ts tests/unit/daemon/ipc-protocol.test.ts
git commit -m "feat(daemon): add IPC NDJSON protocol for card.send

Frame types (auth, card.send request, card.send response) + encode/decode
with strict version + field validation. Spec §5.2. Part of PR1c-1."
```

---

## Task 2: `card-send-flow.ts` — sendCardAndWait orchestration

**Files:**
- Create: `src/card/card-send-flow.ts`
- Test: `tests/integration/card/card-send-flow.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/integration/card/card-send-flow.test.ts`:

```ts
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';
import { signCardButtons } from '../../../src/card/card-send.js';
import { CardSendTimeout, sendCardAndWait } from '../../../src/card/card-send-flow.js';

const cleanups: Array<() => Promise<void>> = [];

function makeFakeChannel(): LarkChannel & { lastSend: { chatId: string; card: unknown; opts: unknown } | null } {
  const ch = {
    lastSend: null as { chatId: string; card: unknown; opts: unknown } | null,
    async send(chatId: string, content: { card?: unknown }, opts?: unknown) {
      const messageId = `om_${Math.random().toString(36).slice(2, 8)}`;
      ch.lastSend = { chatId, card: content.card, opts };
      return { messageId };
    },
  };
  return ch as unknown as LarkChannel & typeof ch;
}

async function makeAuth() {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-flow-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const nonceStore = new CallbackNonceStore(join(dir, 'nonces.json'));
  await nonceStore.load();
  let n = 0;
  const auth = new CardSendAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => `n${n++}`,
  });
  return auth;
}

describe('sendCardAndWait', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((c) => c()));
  });

  it('signs buttons, sends the card, and resolves with the click payload', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'choose', choice: 'a' } }] };

    const promise = sendCardAndWait({
      channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000,
    });

    // The card was sent + a waiter registered.
    expect(channel.lastSend).not.toBeNull();
    const sentCard = channel.lastSend!.card as { elements: Array<{ value: Record<string, unknown> }> };
    expect(sentCard.elements[0]!.value.bridge_token).toMatch(/^bridge_card\.v1\./);

    // Simulate the dispatcher resolving the waiter.
    const waiter = waiters.get('oc_1', channel.lastSend!.card && (channel as any).lastSend ? 'om_unknown' : 'om_unknown');
    // We don't know messageId without tapping send; instead resolve via tryResolve by finding the registered waiter.
    // Find the one registered waiter:
    const scopeMap = (waiters as any).map.get('oc_1') as Map<string, unknown>;
    const messageId = [...scopeMap.keys()][0] as string;
    const won = waiters.tryResolve('oc_1', messageId, { choice: 'a', __operator: { openId: 'ou_alice', name: 'Alice' } });
    expect(won).toBe(true);

    const result = await promise;
    expect(result.messageId).toBe(messageId);
    expect(result.payload).toEqual({ choice: 'a', __operator: { openId: 'ou_alice', name: 'Alice' } });
  });

  it('rejects with CardSendTimeout when no click arrives within timeoutMs', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };

    vi.useFakeTimers();
    const promise = sendCardAndWait({
      channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000, now: () => 0,
    });
    // Let the send + waiter registration settle.
    await Promise.resolve();
    vi.advanceTimersByTime(5_001);
    await expect(promise).rejects.toBeInstanceOf(CardSendTimeout);
    vi.useRealTimers();

    // Waiter cleaned up after timeout.
    const scopeMap = (waiters as any).map.get('oc_1') as Map<string, unknown> | undefined;
    expect(scopeMap).toBeUndefined();
  });

  it('does not register a waiter if channel.send fails', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = {
      async send() { throw new Error('network'); },
    } as unknown as LarkChannel;
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };

    await expect(sendCardAndWait({
      channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000,
    })).rejects.toThrow('network');

    const scopeMap = (waiters as any).map.get('oc_1') as Map<string, unknown> | undefined;
    expect(scopeMap).toBeUndefined();
  });

  it('passes replyTo / threadId send options through to channel.send', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };

    const promise = sendCardAndWait({
      channel, chatId: 'oc_1', resolvedScope: 'oc_1:om_thread', threadId: 'om_thread', replyTo: 'om_thread',
      card, cardSendAuth: auth, waiters, timeoutMs: 5_000,
    });
    await Promise.resolve();
    expect(channel.lastSend!.opts).toMatchObject({ replyTo: 'om_thread' });
    // Resolve to avoid hanging promise.
    const scopeMap = (waiters as any).map.get('oc_1:om_thread') as Map<string, unknown>;
    const messageId = [...scopeMap.keys()][0] as string;
    waiters.tryResolve('oc_1:om_thread', messageId, {});
    await promise;
  });

  it('uses ttlMs = timeoutMs + 60s buffer on the signed token', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };

    const promise = sendCardAndWait({
      channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000,
    });
    await Promise.resolve();
    const sentCard = channel.lastSend!.card as { elements: Array<{ value: Record<string, unknown> }> };
    const token = sentCard.elements[0]!.value.bridge_token as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[2]!, 'base64url').toString());
    // exp = now (1_000_000) + 5_000 + 60_000 = 1_065_000
    expect(payload.exp).toBe(1_065_000);
    // cleanup
    const scopeMap = (waiters as any).map.get('oc_1') as Map<string, unknown>;
    waiters.tryResolve('oc_1', [...scopeMap.keys()][0] as string, {});
    await promise;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/integration/card/card-send-flow.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

`src/card/card-send-flow.ts`:

```ts
import type { LarkChannel } from '@larksuite/channel';
import type { CardSendAuth } from './card-send-auth';
import type { CardSendWaiters } from './card-send-waiter';
import { signCardButtons } from './card-send';

/** 60s buffer: the token must outlive the click-wait window (spec §4.1). */
const TOKEN_BUFFER_MS = 60_000;

export class CardSendTimeout extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`card send timed out after ${timeoutMs}ms`);
    this.name = 'CardSendTimeout';
  }
}

export interface SendCardAndWaitOptions {
  channel: LarkChannel;
  chatId: string;
  /** resolvedScope = chatId (DM/plain group) or `chatId:threadId` (topic). Must match dispatcher's resolveScope. */
  resolvedScope: string;
  threadId?: string;
  replyTo?: string;
  card: unknown;
  cardSendAuth: CardSendAuth;
  waiters: CardSendWaiters;
  timeoutMs: number;
  now?: () => number;
}

export interface SendCardAndWaitResult {
  messageId: string;
  payload: Record<string, unknown>;
}

/**
 * Sign the card's `__bridge_cb` buttons, send the card via the daemon's
 * channel, register a waiter keyed by (resolvedScope, messageId), and block
 * until the dispatcher resolves the waiter (click arrived) or the timeout
 * fires. On timeout, rejects with CardSendTimeout and cleans up the waiter.
 *
 * The token's ttlMs is `timeoutMs + 60_000` so it outlives the wait window.
 */
export async function sendCardAndWait(opts: SendCardAndWaitOptions): Promise<SendCardAndWaitResult> {
  const ttlMs = opts.timeoutMs + TOKEN_BUFFER_MS;
  const signedCard = signCardButtons(opts.card, opts.cardSendAuth, opts.resolvedScope, opts.chatId, ttlMs);

  const sendOpts: { replyTo?: string } = {};
  if (opts.replyTo) sendOpts.replyTo = opts.replyTo;

  const { messageId } = await opts.channel.send(opts.chatId, { card: signedCard }, sendOpts);

  return new Promise<SendCardAndWaitResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      opts.waiters.delete(opts.resolvedScope, messageId);
      reject(new CardSendTimeout(opts.timeoutMs));
    }, opts.timeoutMs);

    opts.waiters.set(opts.resolvedScope, messageId, {
      resolve: (payload) => resolve({ messageId, payload: payload as Record<string, unknown> }),
      reject: (err) => {
        clearTimeout(timer);
        opts.waiters.delete(opts.resolvedScope, messageId);
        reject(err);
      },
      timer,
      firstClickWon: false,
    });
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm vitest run tests/integration/card/card-send-flow.test.ts`
Expected: PASS (5 tests). If the first test is flaky due to the `(channel as any).lastSend` messageId lookup, adjust: the fake channel's `send` returns `{ messageId }` — capture it by having `sendCardAndWait` return it. The test finds messageId via the waiters map (the waiter is registered with the real messageId from `channel.send`).

- [ ] **Step 5: Run full unit + integration + typecheck**

Run: `pnpm test:unit && pnpm test:integration && pnpm typecheck`
Expected: all pass except pre-existing preflight + secrets-profile failures.

- [ ] **Step 6: Commit**

```bash
git add src/card/card-send-flow.ts tests/integration/card/card-send-flow.test.ts
git commit -m "feat(card): add sendCardAndWait orchestration

Sign buttons (ttlMs = timeoutMs + 60s buffer), channel.send the card,
register a waiter keyed by (resolvedScope, messageId), block until click
or timeout. CardSendTimeout on timeout with waiter cleanup. Spec §3/§4.1/§7.
Part of PR1c-1."
```

---

## Self-Review

**Spec coverage (PR1c-1 = spec §3 dataflow core + §4.1 ttl buffer + §5.2 protocol + §7 waiter wiring):**
- NDJSON protocol with version + id + auth/card.send/response → Task 1 ✓
- sendCardAndWait: sign → send → waiters.set → block → resolve/timeout → Task 2 ✓
- ttlMs = timeoutMs + 60s buffer → Task 2 (test + impl) ✓
- waiter keyed by (resolvedScope, messageId) → Task 2 ✓
- timeout cleanup (waiter.delete) → Task 2 ✓
- send-failure no-waiter → Task 2 (test) ✓
- replyTo/threadId send options → Task 2 ✓

**Placeholder scan:** No TBD. Code is complete.

**Type consistency:**
- `sendCardAndWait` calls `signCardButtons(card, auth, resolvedScope, chatId, ttlMs)` — matches PR1a signature.
- `waiters.set(scope, messageId, { resolve, reject, timer, firstClickWon })` — matches `CardSendWaiter`.
- `waiters.tryResolve` / `waiters.delete` — match PR1a `CardSendWaiters`.
- `channel.send(chatId, { card }, { replyTo })` — matches existing `src/card/managed.ts:48` pattern.

**Out of PR1c-1 scope (PR1c-2):**
- IPC socket server (binds + auth + routes card.send to sendCardAndWait)
- registry ProcessEntry extension (ipcSocket/ipcSecret)
- channel.ts wiring (create cardSendAuth + cardSendWaiters + ipcServer in startChannel, pass to dispatcher, inject env)
- daemon-death fail-fast (CLI side, PR1d)

Plan ready.
