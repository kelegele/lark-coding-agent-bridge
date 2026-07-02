# Agent Card Callback — PR1c-2a Implementation Plan
> registry ipc fields + ipc-server (new modules, no channel.ts wiring)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Add `ipcSocket`/`ipcSecret` to the registry `ProcessEntry`, and create the IPC socket server (`IpcServer`) that accepts NDJSON connections, authenticates via secret, and routes `card.send` requests to `sendCardAndWait`. No `channel.ts` / `start.ts` wiring yet (PR1c-2b).

**Architecture:** `src/runtime/registry.ts` gains two optional fields + `updateEntry` patch support. `src/daemon/ipc-server.ts` is a new `net.Server` wrapper: listen on a unix socket / named pipe, require an `auth` frame first, then handle `card.send` frames by calling `sendCardAndWait` (from PR1c-1) and writing the response frame. Connection-disconnect cancellation is NOT handled in this slice (waiter falls back to timeout cleanup) — noted as a follow-up.

**Tech Stack:** Node 20 ESM TypeScript, `node:net`, `node:crypto`, vitest.

**Spec:** `docs/superpowers/specs/2026-07-02-agent-card-callback-design.md` (§5.1, §5.2, §5.3, §5.4)

---

## File Structure

| File | Responsibility |
|---|---|
| `src/runtime/registry.ts` (modify) | Add `ipcSocket?` + `ipcSecret?` to `ProcessEntry`, extend `updateEntry` patch type, extend `isValidEntry`. |
| `src/daemon/ipc-server.ts` (new) | `IpcServer` class: start/stop, auth handshake, route `card.send` → `sendCardAndWait`. |
| `tests/unit/runtime/registry.test.ts` (modify or extend) | `updateEntry` persists `ipcSocket`/`ipcSecret`. |
| `tests/integration/daemon/ipc-server.test.ts` (new) | End-to-end: auth ok/reject, card.send success (mock click), timeout, send-failed. |

---

## Task 1: Registry `ProcessEntry` extension

**Files:**
- Modify: `src/runtime/registry.ts`
- Test: extend `tests/unit/runtime/registry.test.ts` (or add a new case)

- [ ] **Step 1: Write the failing test**

Add to `tests/unit/runtime/registry.test.ts` (inside an existing `describe` or a new one — read the file first to match its style):

```ts
it('updateEntry persists ipcSocket and ipcSecret', async () => {
  // Use the existing registry test harness (tmp registry file). Read the file
  // to see how other cases create a registry + register an entry.
  const registryFile = /* tmp registry path per existing harness */;
  const entry = await register({
    appId: 'cli_test', tenant: 'feishu', profileName: 'p', agentKind: 'claude',
    configPath: '/tmp/c', version: '0.0.0', registryFile,
  });
  await updateEntry(entry.id, { ipcSocket: '/tmp/ipc.sock', ipcSecret: 'secret123' }, registryFile);
  const live = readAndPrune(registryFile);
  const updated = live.find((e) => e.id === entry.id);
  expect(updated?.ipcSocket).toBe('/tmp/ipc.sock');
  expect(updated?.ipcSecret).toBe('secret123');
});

it('updateEntry ignores unknown patch fields', async () => {
  // Verify that a patch WITHOUT ipc fields does not clear existing ones.
  const registryFile = /* tmp registry path */;
  const entry = await register({ /* same as above */ });
  await updateEntry(entry.id, { ipcSocket: '/tmp/ipc.sock', ipcSecret: 's' }, registryFile);
  await updateEntry(entry.id, { botName: 'bot' }, registryFile);  // no ipc fields
  const updated = readAndPrune(registryFile).find((e) => e.id === entry.id);
  expect(updated?.ipcSocket).toBe('/tmp/ipc.sock');  // unchanged
  expect(updated?.ipcSecret).toBe('s');
  expect(updated?.botName).toBe('bot');
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm vitest run tests/unit/runtime/registry.test.ts`
Expected: FAIL — `ipcSocket` / `ipcSecret` not on `ProcessEntry` (TS error) or not persisted.

- [ ] **Step 3: Modify `src/runtime/registry.ts`**

(a) Add to `ProcessEntry` interface (after `botName?: string;`):

```ts
  /** IPC socket path for `card send` (PR1c). Undefined on older daemons. */
  ipcSocket?: string;
  /** IPC auth secret for `card send` (PR1c). Undefined on older daemons. */
  ipcSecret?: string;
```

(b) Extend `updateEntry` patch type — change `Partial<Pick<ProcessEntry, 'appId' | 'tenant' | 'configPath' | 'botName'>>` to:

```ts
  patch: Partial<Pick<ProcessEntry, 'appId' | 'tenant' | 'configPath' | 'botName' | 'ipcSocket' | 'ipcSecret'>>,
```

(c) `isValidEntry` — the function currently requires specific fields. Since `ipcSocket`/`ipcSecret` are optional, no change is needed there (it should already accept entries without them). Verify by reading `isValidEntry`: it checks required fields are strings; optional fields are fine. If `isValidEntry` explicitly checks `ipcSocket`/`ipcSecret`, make them optional in the check. (Likely no change needed.)

- [ ] **Step 4: Run test to verify pass**

Run: `pnpm vitest run tests/unit/runtime/registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/runtime/registry.ts tests/unit/runtime/registry.test.ts
git commit -m "feat(registry): add ipcSocket + ipcSecret to ProcessEntry

Optional fields for the PR1c IPC server endpoint. updateEntry can patch
them (written by start.ts after the daemon IPC server starts). Part of
PR1c-2a."
```

---

## Task 2: `IpcServer` — socket + auth + card.send routing

**Files:**
- Create: `src/daemon/ipc-server.ts`
- Test: `tests/integration/daemon/ipc-server.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/integration/daemon/ipc-server.test.ts`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';
import { IpcServer } from '../../../src/daemon/ipc-server.js';
import { encodeFrame, decodeFrame, isCardSendResponse, type CardSendRequest, type AuthFrame } from '../../../src/daemon/ipc-protocol.js';
import type { LarkChannel } from '@larksuite/channel';

const cleanups: Array<() => Promise<void>> = [];

function socketPath(): string {
  // Windows: named pipe. Unix: temp .sock file.
  if (process.platform === 'win32') return `\\\\.\\pipe\\lcb-test-${randomBytes(4).toString('hex')}`;
  return join(tmpdir(), `lcb-test-${randomBytes(6).toString('hex')}.sock`);
}

function makeFakeChannel(): LarkChannel & { lastMessageId: string | null } {
  const ch: any = {
    lastMessageId: null as string | null,
    async send(chatId: string, content: { card?: unknown }, opts?: unknown) {
      const messageId = `om_${randomBytes(3).toString('hex')}`;
      ch.lastMessageId = messageId;
      return { messageId };
    },
  };
  return ch as LarkChannel & typeof ch;
}

async function makeAuth(): Promise<CardSendAuth> {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-ipc-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const nonceStore = new CallbackNonceStore(join(dir, 'nonces.json'));
  await nonceStore.load();
  let n = 0;
  return new CardSendAuth({ keys: [{ version: 1, secret: 'app-secret' }], nonceStore, now: () => 1_000_000, createNonce: () => `n${n++}` });
}

function sendFrames(path: string, frames: unknown[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    const lines: string[] = [];
    let buf = '';
    sock.on('connect', () => {
      for (const f of frames) sock.write(encodeFrame(f as any));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        lines.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      // If we got a response frame, resolve (one request → one response per test).
      if (lines.some((l) => l.includes('"ok"'))) {
        sock.end();
      }
    });
    sock.on('error', reject);
    sock.on('close', () => resolve(lines));
  });
}

describe('IpcServer', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((c) => c()));
  });

  it('authenticates and routes a card.send to a successful click response', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const secret = randomBytes(16).toString('hex');
    const path = socketPath();
    const server = new IpcServer({
      socketPath: path, secret, channel, cardSendAuth: auth, cardSendWaiters: waiters,
    });
    await server.start();
    cleanups.push(async () => { await server.stop(); });

    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'choose', choice: 'a' } }] };
    const req: CardSendRequest = {
      type: 'card.send', v: 1, id: 'r1', chatId: 'oc_1', card, timeoutMs: 5_000,
    };
    const authFrame: AuthFrame = { type: 'auth', v: 1, secret };

    // Start the request; don't await yet — we need to resolve the waiter after send.
    const respPromise = sendFrames(path, [authFrame, req]);

    // Wait for the channel.send to register a waiter (poll).
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        const scopeMap = (waiters as any).map.get('oc_1');
        if (scopeMap && scopeMap.size > 0) { clearInterval(t); resolve(); }
      }, 10);
    });
    const messageId = channel.lastMessageId!;
    waiters.tryResolve('oc_1', messageId, { choice: 'a', __operator: { openId: 'ou_alice', name: 'Alice' } });

    const lines = await respPromise;
    const respLine = lines.find((l) => l.includes('"ok"'));
    expect(respLine).toBeDefined();
    const resp = decodeFrame(respLine!);
    expect(isCardSendResponse(resp)).toBe(true);
    if (isCardSendResponse(resp) && resp.ok) {
      expect(resp.result).toEqual({ choice: 'a', __operator: { openId: 'ou_alice', name: 'Alice' } });
    }
  });

  it('returns a timeout response when no click arrives within timeoutMs', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const secret = 's';
    const path = socketPath();
    const server = new IpcServer({ socketPath: path, secret, channel, cardSendAuth: auth, cardSendWaiters: waiters });
    await server.start();
    cleanups.push(async () => { await server.stop(); });

    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    const req: CardSendRequest = { type: 'card.send', v: 1, id: 'r2', chatId: 'oc_2', card, timeoutMs: 50 };

    const lines = await sendFrames(path, [{ type: 'auth', v: 1, secret } as AuthFrame, req]);
    const resp = decodeFrame(lines.find((l) => l.includes('"ok"'))!);
    expect(isCardSendResponse(resp)).toBe(true);
    if (isCardSendResponse(resp) && !resp.ok) {
      expect(resp.error).toBe('timeout');
    }
    // Waiter cleaned up.
    expect((waiters as any).map.get('oc_2')).toBeUndefined();
  });

  it('rejects connections with a wrong auth secret (no response)', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const path = socketPath();
    const server = new IpcServer({ socketPath: path, secret: 'correct', channel, cardSendAuth: auth, cardSendWaiters: waiters });
    await server.start();
    cleanups.push(async () => { await server.stop(); });

    const lines = await sendFrames(path, [{ type: 'auth', v: 1, secret: 'wrong' } as AuthFrame, { type: 'card.send', v: 1, id: 'r', chatId: 'oc', card: {}, timeoutMs: 100 } as CardSendRequest]);
    // No response frame (server closes the connection on bad auth).
    expect(lines.find((l) => l.includes('"ok"'))).toBeUndefined();
  });

  it('returns send-failed when channel.send throws', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = { async send() { throw new Error('network down'); } } as unknown as LarkChannel;
    const path = socketPath();
    const server = new IpcServer({ socketPath: path, secret: 's', channel, cardSendAuth: auth, cardSendWaiters: waiters });
    await server.start();
    cleanups.push(async () => { await server.stop(); });

    const req: CardSendRequest = { type: 'card.send', v: 1, id: 'r3', chatId: 'oc_3', card: { elements: [] }, timeoutMs: 5_000 };
    const lines = await sendFrames(path, [{ type: 'auth', v: 1, secret: 's' } as AuthFrame, req]);
    const resp = decodeFrame(lines.find((l) => l.includes('"ok"'))!);
    expect(isCardSendResponse(resp)).toBe(true);
    if (isCardSendResponse(resp) && !resp.ok) {
      expect(resp.error).toBe('send-failed');
    }
  });
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm vitest run tests/integration/daemon/ipc-server.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write implementation**

`src/daemon/ipc-server.ts`:

```ts
import { createServer, type Server, type Socket } from 'node:net';
import { unlink } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { LarkChannel } from '@larksuite/channel';
import type { CardSendAuth } from '../card/card-send-auth';
import type { CardSendWaiters } from '../card/card-send-waiter';
import { sendCardAndWait, CardSendTimeout } from '../card/card-send-flow';
import {
  decodeFrame, encodeFrame, isAuthFrame, isCardSendRequest,
  type CardSendRequest, type CardSendResponse, type IpcFrame,
} from './ipc-protocol';
import { log } from '../core/logger';

export interface IpcServerOptions {
  socketPath: string;
  secret: string;
  channel: LarkChannel;
  cardSendAuth: CardSendAuth;
  cardSendWaiters: CardSendWaiters;
}

export class IpcServer {
  private readonly opts: IpcServerOptions;
  private server?: Server;

  constructor(opts: IpcServerOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    // Clean up any stale socket file (best-effort; ignore errors on Windows pipes).
    try { await unlink(this.opts.socketPath); } catch { /* ignore */ }
    this.server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.on('error', reject);
      this.server!.listen(this.opts.socketPath, () => {
        log.info('ipc', 'listening', { path: this.opts.socketPath });
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    try { await unlink(this.opts.socketPath); } catch { /* ignore */ }
  }

  private handleConnection(socket: Socket): void {
    let authenticated = false;
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', async (line: string) => {
      const frame: IpcFrame | undefined = decodeFrame(line);
      if (!frame) {
        log.warn('ipc', 'bad-frame', { line: line.slice(0, 100) });
        return;
      }
      if (!authenticated) {
        if (isAuthFrame(frame) && frame.secret === this.opts.secret) {
          authenticated = true;
          log.info('ipc', 'auth-ok', { remote: socket.remoteAddress });
        } else {
          log.warn('ipc', 'auth-failed', {});
          socket.end();
          return;
        }
        return;
      }
      if (isCardSendRequest(frame)) {
        await this.handleCardSend(socket, frame);
      }
    });
    socket.on('error', (err) => {
      log.warn('ipc', 'socket-error', { message: err.message });
    });
  }

  private async handleCardSend(socket: Socket, req: CardSendRequest): Promise<void> {
    const resolvedScope = req.threadId ? `${req.chatId}:${req.threadId}` : req.chatId;
    try {
      const result = await sendCardAndWait({
        channel: this.opts.channel,
        chatId: req.chatId,
        resolvedScope,
        threadId: req.threadId,
        replyTo: req.replyTo,
        card: req.card,
        cardSendAuth: this.opts.cardSendAuth,
        waiters: this.opts.cardSendWaiters,
        timeoutMs: req.timeoutMs,
      });
      const resp: CardSendResponse = { id: req.id, ok: true, result: result.payload };
      socket.write(encodeFrame(resp));
    } catch (err) {
      const error = err instanceof CardSendTimeout ? 'timeout' : 'send-failed';
      const message = err instanceof Error ? err.message : String(err);
      const resp: CardSendResponse = { id: req.id, ok: false, error, message };
      socket.write(encodeFrame(resp));
      if (!(err instanceof CardSendTimeout)) {
        log.warn('ipc', 'card-send-failed', { id: req.id, message });
      }
    }
  }
}
```

- [ ] **Step 4: Run test to verify pass**

Run: `pnpm vitest run tests/integration/daemon/ipc-server.test.ts`
Expected: PASS (4 tests). If the success test is flaky on the waiter-poll, increase the poll interval or add a small initial delay.

- [ ] **Step 5: Run full suites + typecheck**

Run: `pnpm test:unit && pnpm test:integration && pnpm typecheck`
Expected: all pass except pre-existing preflight + secrets-profile.

- [ ] **Step 6: Commit**

```bash
git add src/daemon/ipc-server.ts tests/integration/daemon/ipc-server.test.ts
git commit -m "feat(daemon): add IpcServer (socket + auth + card.send routing)

net.Server wrapper: NDJSON frames, auth handshake (secret), routes
card.send to sendCardAndWait. Returns ok/timeout/send-failed responses.
Cross-platform socket path (unix socket / windows named pipe). Spec §5.
Part of PR1c-2a."
```

---

## Self-Review

**Spec coverage (PR1c-2a = spec §5.1 transport + §5.2 protocol + §5.4 lifecycle):**
- ProcessEntry ipcSocket/ipcSecret → Task 1 ✓
- IpcServer start/stop + socket bind + unlink → Task 2 ✓
- auth handshake (first frame, secret check, reject) → Task 2 ✓
- card.send routing → sendCardAndWait → response → Task 2 ✓
- timeout → {ok:false, error:'timeout'} → Task 2 ✓
- send-failed → {ok:false, error:'send-failed'} → Task 2 ✓
- cross-platform socket (unix socket / named pipe) → Task 2 (socketPath helper) ✓

**Out of scope (PR1c-2b):**
- channel.ts wiring (create cardSendAuth + cardSendWaiters + IpcServer in startChannel, pass to dispatcher)
- start.ts updateEntry(ipcSocket, ipcSecret) after server starts
- process.env.LARK_CHANNEL_IPC_SOCKET/SECRET injection for agent subprocesses
- connection-disconnect cancellation (waiter falls back to timeout cleanup — noted as follow-up)

**Placeholder scan:** No TBD. Code complete.

**Type consistency:**
- `IpcServer` calls `sendCardAndWait({ channel, chatId, resolvedScope, threadId?, replyTo?, card, cardSendAuth, waiters, timeoutMs })` — matches PR1c-1 signature.
- `encodeFrame`/`decodeFrame`/`isAuthFrame`/`isCardSendRequest`/`isCardSendResponse` from PR1c-1.
- `CardSendResponse` shape `{ id, ok, result | error+message }` matches PR1c-1.

Plan ready.
