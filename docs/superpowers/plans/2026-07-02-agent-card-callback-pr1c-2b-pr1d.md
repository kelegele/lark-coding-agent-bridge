# Agent Card Callback — PR1c-2b + PR1d Implementation Plan
> channel.ts/start.ts wiring + CLI `card send` (end-to-end enablement)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Wire the IpcServer into the daemon (start it in `startChannel`, pass `cardSendAuth`/`cardSendWaiters` to the dispatcher, inject endpoint into `process.env` for agent subprocesses, persist to registry) and create the `lark-channel-bridge card send` CLI subcommand. After this, end-to-end `card send` works.

**Architecture:** `src/bot/channel.ts` creates `cardSendAuth` + `cardSendWaiters` alongside `callbackAuth`, starts an `IpcServer` on `~/.lark-channel/ipc-<profileHash>.sock`, exposes `ipcSocketPath`/`ipcSecret` on `BridgeChannel`, sets `process.env.LARK_CHANNEL_IPC_SOCKET`/`_SECRET` (agent subprocesses inherit via `mergeProcessEnv`). `src/cli/commands/start.ts` writes the endpoint to the registry via `updateEntry`. New `src/cli/commands/card.ts` + registration in `src/cli/index.ts` implements the CLI: read endpoint from env (preferred) or registry, connect, auth, send `card.send`, print payload, exit.

**Tech Stack:** Node 20 ESM TypeScript, `node:net`, `node:crypto`, commander, vitest.

**Spec:** `docs/superpowers/specs/2026-07-02-agent-card-callback-design.md` (§3, §5.3, §5.4, §8)

---

## File Structure

| File | Responsibility |
|---|---|
| `src/bot/channel.ts` (modify) | Create cardSendAuth + cardSendWaiters, start IpcServer, expose endpoint on BridgeChannel, pass deps to dispatcher, set process.env. |
| `src/cli/commands/start.ts` (modify) | updateEntry(ipcSocket, ipcSecret) after channel start. |
| `src/cli/commands/card.ts` (new) | `runCardSend` — CLI subcommand implementation. |
| `src/cli/index.ts` (modify) | Register `card send` subcommand. |
| `tests/unit/cli/card.test.ts` (new) | Unit tests for endpoint resolution + exit-code logic (mock socket). |

---

## Task 1: channel.ts + start.ts wiring

**Files:**
- Modify: `src/bot/channel.ts`
- Modify: `src/cli/commands/start.ts`

- [ ] **Step 1: Modify `src/bot/channel.ts`**

**(a) Imports.** Add near the existing card imports:

```ts
import { CardSendAuth } from '../card/card-send-auth';
import { CardSendWaiters } from '../card/card-send-waiter';
import { IpcServer } from '../daemon/ipc-server';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
```

(If `dirname`/`join` already imported, don't duplicate. If `createHash`/`randomBytes` already imported, don't duplicate.)

**(b) Extend `BridgeChannel` interface** (line ~164):

```ts
export interface BridgeChannel {
  channel: LarkChannel;
  ipcSocketPath?: string;
  ipcSecret?: string;
  disconnect(): Promise<void>;
}
```

**(c) Create cardSendAuth + cardSendWaiters + IpcServer in `startChannel`** — right after `callbackAuth` is created (after line ~204, before `const activePolicyFingerprints`):

```ts
  // Card-send callback infra (PR1c). cardSendAuth reuses the same appSecret +
  // nonce store (namespaced internally) as callbackAuth.
  const cardSendAuth = callbackNonceStore
    ? new CardSendAuth({
        keys: [{ version: 1, secret: appSecret }],
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const cardSendWaiters = new CardSendWaiters();

  // IPC server for `lark-channel-bridge card send` (PR1c-2b). Socket path is
  // short (under ~/.lark-channel/ipc-<hash>.sock) to stay under macOS's 104-
  // char unix socket limit. Secret is random per-startup.
  let ipcServer: IpcServer | undefined;
  let ipcSocketPath: string | undefined;
  let ipcSecret: string | undefined;
  if (cardSendAuth && deps.appPaths?.profileDir) {
    const profile = deps.appPaths.profileDir.split('/').filter(Boolean).pop() ?? 'default';
    const hash = createHash('sha256').update(profile).digest('hex').slice(0, 8);
    const rootDir = dirname(deps.appPaths.profileDir); // ~/.lark-channel
    ipcSocketPath = join(rootDir, `ipc-${hash}.sock`);
    ipcSecret = randomBytes(32).toString('hex');
    ipcServer = new IpcServer({
      socketPath: ipcSocketPath,
      secret: ipcSecret,
      channel,
      cardSendAuth,
      cardSendWaiters,
    });
    // Inject into process.env so agent subprocesses (spawned via mergeProcessEnv)
    // inherit the endpoint — the `card send` CLI reads it from env first.
    process.env.LARK_CHANNEL_IPC_SOCKET = ipcSocketPath;
    process.env.LARK_CHANNEL_IPC_SECRET = ipcSecret;
  }
```

Wait — `channel` is created later in `startChannel` (the `createLarkChannel` call). Read the function to find where `channel` is assigned, then start the IPC server AFTER `channel` is available (e.g., right before `return { channel, disconnect }`). Move the `IpcServer` construction + start to after `channel` exists. The `cardSendAuth` / `cardSendWaiters` / `ipcSocketPath` / `ipcSecret` declarations can stay early; the `new IpcServer(...)` + `await ipcServer.start()` + `process.env` injection must happen after `channel` is created.

**(d) Pass deps to dispatcher.** In the `cardAction` handler (line ~357), add `cardSendAuth` and `cardSendWaiters` to the `handleCardAction` call:

```ts
        await handleCardAction({
          channel,
          evt,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          agent,
          processPool: pool,
          runExecutor: executor,
          controls,
          pending,
          chatModeCache,
          callbackAuth,
          callbackPolicyFingerprintForScope: (scope) => activePolicyFingerprints.get(scope),
          cardSendAuth,
          cardSendWaiters,
        });
```

**(e) Start IPC server + expose endpoint in the return.** Find the `return { channel, disconnect: async () => { ... } }` block (line ~459). Before the return, start the IPC server (if created):

```ts
  if (ipcServer) {
    try {
      await ipcServer.start();
    } catch (err) {
      log.warn('ipc', 'start-failed', { message: err instanceof Error ? err.message : String(err) });
      ipcServer = undefined;
      ipcSocketPath = undefined;
      ipcSecret = undefined;
    }
  }
```

Then in the returned object:

```ts
  return {
    channel,
    ipcSocketPath,
    ipcSecret,
    disconnect: async () => {
      activeRuns.pauseNewRuns('bridge-disconnect');
      ownerRefresh.stop();
      knownChatsRefresh.stop();
      keepalive.stop();
      // ... existing disconnect body ...
      // Add: stop the IPC server.
      try { await ipcServer?.stop(); } catch { /* ignore */ }
      // ... existing rest ...
    },
  };
```

Add `await ipcServer?.stop();` inside the existing `disconnect` function (best-effort, alongside the other `Promise.allSettled` cleanup or after it).

- [ ] **Step 2: Modify `src/cli/commands/start.ts`**

After `bridge = await startChannel(...)` and the `botName` updateEntry (line ~340), add an `updateEntry` for the IPC endpoint. Find the block:

```ts
        const botName = bridge.channel.botIdentity?.name;
        if (botName) {
          await updateEntry(entry.id, { botName }, appPaths.userRegistryFile).catch((err) =>
            log.warn('registry', 'update-failed', { step: 'botName', err: String(err) }),
          );
        }
```

Add after it:

```ts
        if (bridge.ipcSocketPath && bridge.ipcSecret) {
          await updateEntry(entry.id, { ipcSocket: bridge.ipcSocketPath, ipcSecret: bridge.ipcSecret }, appPaths.userRegistryFile).catch((err) =>
            log.warn('registry', 'update-failed', { step: 'ipc', err: String(err) }),
          );
        }
```

- [ ] **Step 3: Run typecheck + existing tests**

Run: `pnpm typecheck && pnpm test:unit && pnpm test:integration`
Expected: no new failures (only pre-existing preflight + secrets-profile). The new wiring doesn't break existing tests because `cardSendAuth`/`cardSendWaiters` are optional deps and the IPC server start failure is caught + logged.

- [ ] **Step 4: Commit**

```bash
git add src/bot/channel.ts src/cli/commands/start.ts
git commit -m "feat(daemon): wire IpcServer into startChannel + registry

startChannel creates cardSendAuth + cardSendWaiters alongside callbackAuth,
starts an IpcServer on ~/.lark-channel/ipc-<hash>.sock, injects endpoint
into process.env (agent subprocesss inherit), and exposes it on
BridgeChannel. start.ts persists ipcSocket/ipcSecret to the registry.
dispatcher receives cardSendAuth + cardSendWaiters. Spec §3/§5.3. Part of
PR1c-2b."
```

---

## Task 2: CLI `card send` subcommand

**Files:**
- Create: `src/cli/commands/card.ts`
- Modify: `src/cli/index.ts` (register the command)
- Test: `tests/unit/cli/card.test.ts`

- [ ] **Step 1: Write the failing test**

`tests/unit/cli/card.test.ts` — unit-test the endpoint resolution + frame building logic (mock the socket). The CLI is a thin layer; test the helpers it uses.

```ts
import { describe, expect, it } from 'vitest';
import { resolveIpcEndpoint } from '../../../src/cli/commands/card.js';

describe('resolveIpcEndpoint', () => {
  it('prefers env vars', () => {
    const ep = resolveIpcEndpoint({
      env: { LARK_CHANNEL_IPC_SOCKET: '/tmp/env.sock', LARK_CHANNEL_IPC_SECRET: 'env-secret' },
      registryEntry: { ipcSocket: '/tmp/reg.sock', ipcSecret: 'reg-secret' },
    });
    expect(ep).toEqual({ socketPath: '/tmp/env.sock', secret: 'env-secret' });
  });

  it('falls back to registry entry when env is missing', () => {
    const ep = resolveIpcEndpoint({
      env: {},
      registryEntry: { ipcSocket: '/tmp/reg.sock', ipcSecret: 'reg-secret' },
    });
    expect(ep).toEqual({ socketPath: '/tmp/reg.sock', secret: 'reg-secret' });
  });

  it('returns undefined when neither env nor registry has the endpoint', () => {
    expect(resolveIpcEndpoint({ env: {}, registryEntry: undefined })).toBeUndefined();
    expect(resolveIpcEndpoint({ env: {}, registryEntry: { ipcSocket: undefined, ipcSecret: undefined } })).toBeUndefined();
  });

  it('requires both socketPath and secret', () => {
    expect(resolveIpcEndpoint({ env: { LARK_CHANNEL_IPC_SOCKET: '/tmp/x' }, registryEntry: undefined })).toBeUndefined();
    expect(resolveIpcEndpoint({ env: { LARK_CHANNEL_IPC_SECRET: 's' }, registryEntry: undefined })).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm vitest run tests/unit/cli/card.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write `src/cli/commands/card.ts`**

```ts
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { resolveIpcEndpoint, type IpcEndpoint } from './card-endpoint.js';
import { encodeFrame, decodeFrame, isCardSendResponse, type CardSendRequest, type CardSendResponse, type AuthFrame } from '../../daemon/ipc-protocol.js';
import { readAndPrune, type ProcessEntry } from '../../runtime/registry.js';
import { readActiveProfile } from '../../config/profile-store.js';
import { paths } from '../../config/paths.js';

export interface CardSendCliOptions {
  chatId: string;
  cardPath: string; // path or '-' for stdin
  timeoutSec?: number;
  profile?: string;
}

export async function runCardSend(opts: CardSendCliOptions): Promise<void> {
  const timeoutMs = (opts.timeoutSec ?? 300) * 1000;
  if (timeoutMs > 3_600_000) {
    console.error('timeout exceeds 3600s max');
    process.exit(1);
  }

  // Read card JSON.
  let cardText: string;
  if (opts.cardPath === '-') {
    cardText = await readAllStdin();
  } else {
    cardText = await readFile(opts.cardPath, 'utf8');
  }
  let card: unknown;
  try {
    card = JSON.parse(cardText);
  } catch (err) {
    console.error(`bad card JSON: ${(err as Error).message}`);
    process.exit(2);
  }

  // Resolve endpoint.
  const profile = opts.profile ?? (await readActiveProfile(paths.rootDir)) ?? 'claude';
  const entries = readAndPrune();
  const registryEntry = entries.find((e) => e.profileName === profile);
  const endpoint = resolveIpcEndpoint({ env: process.env, registryEntry });
  if (!endpoint) {
    console.error(`no daemon IPC endpoint for profile "${profile}". Is the bridge running? (lark-channel-bridge status)`);
    process.exit(1);
  }

  // Send request + read response.
  const req: CardSendRequest = {
    type: 'card.send', v: 1, id: `cli-${Date.now()}`,
    chatId: opts.chatId, card, timeoutMs,
  };
  const authFrame: AuthFrame = { type: 'auth', v: 1, secret: endpoint.secret };

  try {
    const resp = await sendAndReceive(endpoint, authFrame, req);
    if (resp.ok) {
      process.stdout.write(`${JSON.stringify(resp.result)}\n`);
      process.exit(0);
    }
    console.error(`card send failed: ${resp.error}: ${resp.message}`);
    process.exit(resp.error === 'timeout' ? 124 : 1);
  } catch (err) {
    console.error(`card send error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function sendAndReceive(endpoint: IpcEndpoint, authFrame: AuthFrame, req: CardSendRequest): Promise<CardSendResponse> {
  return new Promise((resolve, reject) => {
    const sock = connect(endpoint.socketPath);
    const timeout = setTimeout(() => {
      sock.destroy();
      reject(new Error('connect timeout'));
    }, 5_000);
    let buf = '';
    sock.on('connect', () => {
      sock.write(encodeFrame(authFrame));
      sock.write(encodeFrame(req));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        const frame = decodeFrame(line);
        if (isCardSendResponse(frame)) {
          clearTimeout(timeout);
          sock.end();
          resolve(frame);
        }
      }
    });
    sock.on('error', (err) => { clearTimeout(timeout); reject(err); });
  });
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
```

Create `src/cli/commands/card-endpoint.ts` (extracted for testability):

```ts
export interface IpcEndpoint {
  socketPath: string;
  secret: string;
}

export interface ResolveIpcEndpointInput {
  env: Record<string, string | undefined>;
  registryEntry?: { ipcSocket?: string; ipcSecret?: string } | undefined;
}

export function resolveIpcEndpoint(input: ResolveIpcEndpointInput): IpcEndpoint | undefined {
  const envSocket = input.env.LARK_CHANNEL_IPC_SOCKET;
  const envSecret = input.env.LARK_CHANNEL_IPC_SECRET;
  if (envSocket && envSecret) return { socketPath: envSocket, secret: envSecret };
  const regSocket = input.registryEntry?.ipcSocket;
  const regSecret = input.registryEntry?.ipcSecret;
  if (regSocket && regSecret) return { socketPath: regSocket, secret: regSecret };
  return undefined;
}
```

Update the import in `card.ts` to `'./card-endpoint.js'` (relative path: `./card-endpoint.js`). Note the test imports `resolveIpcEndpoint` from `../../../src/cli/commands/card.js` — change the test import to `'../../../src/cli/commands/card-endpoint.js'` so the test imports from the module that actually exports it. (Or re-export from card.ts: `export { resolveIpcEndpoint } from './card-endpoint.js';`)

- [ ] **Step 4: Run test to verify pass**

Run: `pnpm vitest run tests/unit/cli/card.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Register the command in `src/cli/index.ts`**

Add the import (near the other command imports):

```ts
import { runCardSend } from './commands/card';
```

Add a `card` command group + `send` subcommand (before `program.parseAsync`):

```ts
const card = program
  .command('card')
  .description('Send interactive cards (agent card-callback feature)');

card
  .command('send')
  .description('Send an interactive card and wait for a button click. Outputs the click payload JSON on stdout.')
  .requiredOption('--chat-id <oc>', 'target chat id')
  .requiredOption('--card <path|->', 'card JSON file path, or - for stdin')
  .option('--timeout <sec>', 'wait timeout in seconds (default 300, max 3600)', (v: string) => Number(v))
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { chatId: string; card: string; timeout?: number; profile?: string }) => {
    await runCardSend(opts);
  });
```

- [ ] **Step 6: Run typecheck + build + tests**

Run: `pnpm typecheck && pnpm build && pnpm test:unit && pnpm test:integration`
Expected: all pass except pre-existing preflight + secrets-profile. Build must succeed (the CLI is the published binary).

- [ ] **Step 7: Commit**

```bash
git add src/cli/commands/card.ts src/cli/commands/card-endpoint.ts src/cli/index.ts tests/unit/cli/card.test.ts
git commit -m "feat(cli): add 'card send' subcommand

Connects to the daemon IPC socket (env LARK_CHANNEL_IPC_SOCKET/SECRET
preferred, falls back to registry), sends an auth frame + card.send
request, prints the click payload JSON on stdout. Exit codes: 0 success,
124 timeout, 2 bad card JSON, 1 other. Spec §8. Part of PR1d."
```

---

## Self-Review

**Spec coverage (PR1c-2b + PR1d = spec §3 wiring + §5.3 endpoint + §5.4 lifecycle + §8 CLI):**
- daemon creates cardSendAuth + cardSendWaiters → Task 1 (c) ✓
- IpcServer started with channel + auth + waiters → Task 1 (c) ✓
- endpoint injected into process.env → Task 1 (c) ✓
- endpoint exposed on BridgeChannel → Task 1 (b) ✓
- dispatcher receives cardSendAuth + cardSendWaiters → Task 1 (d) ✓
- start.ts persists ipcSocket/ipcSecret → Task 1 (Step 2) ✓
- IpcServer stopped on disconnect → Task 1 (e) ✓
- CLI: env-preferred endpoint resolution + registry fallback → Task 2 (card-endpoint) ✓
- CLI: auth + card.send + response → Task 2 (card.ts) ✓
- CLI: exit codes 0/124/2/1 → Task 2 (card.ts) ✓
- CLI: --card - stdin, --timeout, --profile → Task 2 (index.ts) ✓
- socket path shortening (ipc-<hash>.sock) → Task 1 (c) ✓

**Out of scope (follow-up):**
- connection-disconnect cancellation (waiter falls back to timeout cleanup)
- `--multi` multiple clicks + `card update` (PR2)
- agent system prompt update + README (PR3) — can be done after end-to-end verification

**Placeholder scan:** No TBD. Code complete (channel.ts changes require reading the function to place the IpcServer start after `channel` exists — implementer must read startChannel to find that location).

**Type consistency:**
- `BridgeChannel.ipcSocketPath?` / `ipcSecret?` match `start.ts` reading `bridge.ipcSocketPath` / `bridge.ipcSecret`.
- `handleCardAction` deps `cardSendAuth?` / `cardSendWaiters?` (from PR1b) match the values passed.
- `IpcServer` constructor options match PR1c-2a.
- `resolveIpcEndpoint` input shape matches `process.env` + registry entry.

Plan ready.
