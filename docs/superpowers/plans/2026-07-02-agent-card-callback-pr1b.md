# Agent Card Callback — PR1b Implementation Plan
> dispatcher prefix routing + card-send branch + integration tests

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Wire the PR1a pure-logic layer (`CardSendAuth`, `CardSendWaiters`, `stripCardSendMarker`) into the card-action dispatcher. Route `bridge_card.v1` tokens to the card-send waiter path (no active-run check), keep `bridge_cb.v1` on the existing active-run path, and make `__bridge_cb` take precedence over `cmd` when both are present.

**Architecture:** Modify `src/card/dispatcher.ts` — add `cardSendAuth` + `cardSendWaiters` to `CardDispatchDeps`, insert a **`bridge_card.v1`-only interception branch** BEFORE the existing `cmd` branch, add a `verifyCardSendToken` helper. The new branch ONLY routes `bridge_card.v1`-prefixed tokens to the card-send waiter; `bridge_cb.v1` tokens and tokenless `cmd` cards fall through to the existing `cmd` / `forwardToAgent` paths UNCHANGED (preserves path A/D/B). New integration test file reuses the existing harness pattern.

**Tech Stack:** Node 20 ESM TypeScript, vitest, `@larksuite/channel`.

**Spec:** `docs/superpowers/specs/2026-07-02-agent-card-callback-design.md` (§6.1)

---

## File Structure

| File | Responsibility |
|---|---|
| `src/card/dispatcher.ts` (modify) | Add card-send deps, prefix-routing branch, `verifyCardSendToken`. |
| `tests/integration/card/card-send-dispatch.test.ts` (new) | Integration tests: card-send waiter hit, no-waiter drop, tampered token, bridge_cb.v1 fallback unaffected, cmd precedence. |

---

## Task 1: Dispatcher prefix routing + card-send branch

**Files:**
- Modify: `src/card/dispatcher.ts`
- Test: `tests/integration/card/card-send-dispatch.test.ts`

- [ ] **Step 1: Write the failing integration test**

`tests/integration/card/card-send-dispatch.test.ts`:

```ts
import type { CardActionEvent } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import type { ChatModeCache } from '../../../src/bot/chat-mode-cache.js';
import { PendingQueue } from '../../../src/bot/pending-queue.js';
import { CallbackAuth } from '../../../src/card/callback-auth.js';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';
import { handleCardAction } from '../../../src/card/dispatcher.js';
import type { Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter, type FakeAgentRun } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

async function createHarness(opts: { chatMode?: 'p2p' | 'group' | 'topic' } = {}) {
  const profile = await createTmpProfile();
  cleanups.push(() => profile.cleanup());
  const channel = createFakeChannel();
  const chatModeCache: ChatModeCache = {
    async resolve() {
      return (opts.chatMode ?? 'group') as 'p2p' | 'group' | 'topic';
    },
  } as ChatModeCache;
  const profileConfig = createDefaultProfileConfig();
  const controls: Controls = {
    profileConfig,
    rootConfig: profile.rootConfig,
    activeProfileName: profile.profileName,
    reload: async () => {},
  } as unknown as Controls;
  const sessions = new SessionStore(profile.paths.sessionsFile);
  const workspaces = new WorkspaceStore(profile.paths.workspacesFile);
  const activeRuns = new ActiveRuns(1);
  const pending = new PendingQueue();
  const agent = new FakeAgentAdapter();

  const nonceStore = new CallbackNonceStore(profile.paths.noncesFile);
  await nonceStore.load();
  const callbackAuth = new CallbackAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => 'cb-nonce',
  });
  // card-send auth reuses the same nonce store (namespaced internally) + secret.
  const cardSendAuth = new CardSendAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => 'card-nonce',
  });
  const cardSendWaiters = new CardSendWaiters();

  const chatId = 'oc_group';

  async function dispatch(
    value: Record<string, unknown>,
    formValue?: Record<string, unknown>,
    messageId = 'om_card',
  ): Promise<void> {
    const evt: CardActionEvent = {
      action: { value },
      operator: { openId: 'ou_owner', name: 'Owner' },
      chatId,
      messageId,
    } as unknown as CardActionEvent;
    if (formValue) {
      (evt as CardActionEvent & { raw?: unknown }).raw = { action: { form_value: formValue } };
    }
    await handleCardAction({
      channel,
      evt,
      sessions,
      workspaces,
      activeRuns,
      agent,
      controls,
      pending,
      chatModeCache,
      callbackAuth,
      cardSendAuth,
      cardSendWaiters,
    });
  }

  function cardToken(action: string, overrides: { scope?: string; chatId?: string; nonce?: string } = {}): string {
    return cardSendAuth.sign({
      resolvedScope: overrides.scope ?? chatId,
      chatId: overrides.chatId ?? chatId,
      action,
      ttlMs: 60_000,
    });
  }

  return {
    channel, chatModeCache, profileConfig, controls, sessions, workspaces, activeRuns,
    pending, agent, callbackAuth, cardSendAuth, cardSendWaiters, chatId, dispatch, cardToken,
  };
}

describe('card-send dispatch (bridge_card.v1)', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((c) => c()));
  });

  it('routes a valid bridge_card.v1 token to the card-send waiter (tryResolve)', async () => {
    const h = await createHarness();
    const resolve = vi.fn();
    const reject = vi.fn();
    h.cardSendWaiters.set('oc_group', 'om_card', {
      resolve, reject, timer: setTimeout(() => {}, 100_000), firstClickWon: false,
    });

    await h.dispatch({
      __bridge_cb: true,
      action: 'choose',
      choice: 'a',
      bridge_token: h.cardToken('choose'),
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ choice: 'a', __operator: { openId: 'ou_owner', name: 'Owner' } }),
    );
    // Waiter removed after resolve.
    expect(h.cardSendWaiters.get('oc_group', 'om_card')).toBeUndefined();
    // Not forwarded to pending queue.
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('drops silently when a valid card-send token has no waiter (daemon restarted / clicked after timeout)', async () => {
    const h = await createHarness();
    // No waiter registered.
    await h.dispatch({
      __bridge_cb: true,
      action: 'choose',
      choice: 'a',
      bridge_token: h.cardToken('choose'),
    });
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('does not resolve the waiter when the bridge_card.v1 token is tampered', async () => {
    const h = await createHarness();
    const resolve = vi.fn();
    h.cardSendWaiters.set('oc_group', 'om_card', {
      resolve, reject: vi.fn(), timer: setTimeout(() => {}, 100_000), firstClickWon: false,
    });
    const token = h.cardToken('choose');
    const parts = token.split('.');
    const badSig = parts[3]!.endsWith('A') ? parts[3]!.slice(0, -1) + 'B' : parts[3]!.slice(0, -1) + 'A';
    const tampered = [parts[0], parts[1], parts[2], badSig].join('.');

    await h.dispatch({
      __bridge_cb: true, action: 'choose', choice: 'a', bridge_token: tampered,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(h.cardSendWaiters.get('oc_group', 'om_card')).toBeDefined();
  });

  it('falls back to bridge_cb.v1 active-run path for non-card-send tokens (unchanged behavior)', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);
    // bridge_cb.v1 token (CallbackAuth, not CardSendAuth).
    const cbToken = h.callbackAuth.sign({
      runId: 'run-active',
      scope: 'oc_group',
      chatId: 'oc_group',
      operatorOpenId: 'ou_owner',
      action: 'agent_callback',
      policyFingerprint: '',
      ttlMs: 60_000,
    });
    await h.dispatch({
      __bridge_cb: true, bridge_token: cbToken, choice: 'x',
    });
    const queued = h.pending.cancel('oc_group');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain('[card-click]');
  });

  it('routes bridge_card.v1 to card-send even when cmd is also present', async () => {
    const h = await createHarness();
    const resolve = vi.fn();
    h.cardSendWaiters.set('oc_group', 'om_card', {
      resolve, reject: vi.fn(), timer: setTimeout(() => {}, 100_000), firstClickWon: false,
    });
    // Payload has BOTH cmd and __bridge_cb + bridge_card.v1 token — card-send
    // interception (bridge_card.v1 prefix) wins over cmd.
    await h.dispatch({
      __bridge_cb: true,
      cmd: 'stop',
      action: 'choose',
      bridge_token: h.cardToken('choose'),
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    // cmd 'stop' did NOT run (no active run was stopped).
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/integration/card/card-send-dispatch.test.ts`
Expected: FAIL — `cardSendAuth` / `cardSendWaiters` not accepted on `CardDispatchDeps` (TypeScript error) and/or card-send tokens fall through to the active-run path (resolve not called).

- [ ] **Step 3: Modify `src/card/dispatcher.ts`**

Apply these precise edits:

**(a) Add imports** — after the existing `import type { CallbackAuth } from './callback-auth';` line (line 7), add:

```ts
import type { CardSendAuth } from './card-send-auth';
import type { CardSendWaiters } from './card-send-waiter';
import { stripCardSendMarker } from './card-send';
```

**(b) Extend `CardDispatchDeps`** — add two optional fields at the end of the interface (after `callbackPolicyFingerprintForScope?`):

```ts
  cardSendAuth?: CardSendAuth;
  cardSendWaiters?: CardSendWaiters;
```

**(c) Insert the `bridge_card.v1` interception branch BEFORE the `cmd` branch.** In `handleCardAction`, the current order is:
1. legacy `__claude_cb` check → return
2. `cmd` branch → return
3. `__bridge_cb` branch → forwardToAgent

The new branch ONLY intercepts `bridge_card.v1`-prefixed tokens. `bridge_cb.v1` and tokenless payloads fall through to the existing `cmd` + `__bridge_cb` fallback paths UNCHANGED — this preserves path A (bridge self-sent cmd card with bridge_cb.v1 token), path D (agent self-sent cmd card, no token), and path B (active-run callback with bridge_cb.v1 token).

Find the line `const cmd = typeof payload.cmd === 'string' ? payload.cmd : '';` and insert the new branch BEFORE it:

```ts
  // Agent-driven card-send callback (bridge_card.v1): route to the card-send
  // waiter BEFORE the cmd branch. A bridge_card.v1 token means the button was
  // signed by the daemon's CardSendAuth for a `card send` flow — it never
  // carries a cmd the bridge should run. bridge_cb.v1 tokens and tokenless
  // cmd cards fall through to the existing cmd / forwardToAgent paths.
  if (BRIDGE_CALLBACK_MARKER in payload) {
    const token = typeof payload.bridge_token === 'string' ? payload.bridge_token : '';
    if (token.startsWith('bridge_card.v1.')) {
      const action = typeof payload.action === 'string' ? payload.action : 'card_send';
      if (!verifyCardSendToken(deps, payload, scope, action)) return;
      const stripped = stripCardSendMarker(payload, formValue, {
        openId: operatorId,
        name: deps.evt.operator.name,
      });
      if (deps.cardSendWaiters?.tryResolve(scope, deps.evt.messageId, stripped)) return;
      log.info('cardAction', 'card-send-no-waiter', { scope, messageId: deps.evt.messageId });
      return;
    }
  }

  const cmd = typeof payload.cmd === 'string' ? payload.cmd : '';
  if (cmd) {
    // ... existing cmd branch unchanged ...
  }

  // ... existing __bridge_cb fallback (forwardToAgent) unchanged ...
  return;
```

The existing `cmd` branch and the existing trailing `if (BRIDGE_CALLBACK_MARKER in payload) { ... forwardToAgent ... }` block stay EXACTLY as they are. Only the new `bridge_card.v1.` interception is inserted before `const cmd`.

**(d) Add the `verifyCardSendToken` helper** — place it near `verifyBridgeToken` (after that function, before `isSignedBridgeCallback`):

```ts
function verifyCardSendToken(
  deps: CardDispatchDeps,
  payload: Record<string, unknown>,
  scope: string,
  action: string,
): boolean {
  const token = typeof payload.bridge_token === 'string' ? payload.bridge_token : '';
  if (!deps.cardSendAuth || !token) {
    log.info('cardAction', 'skip-card-send-auth-missing', { scope, action });
    log.warn('card-send', 'denied', { scope, action, reason: 'missing-token-or-auth' });
    return false;
  }
  const result = deps.cardSendAuth.verify(token, {
    resolvedScope: scope,
    chatId: deps.evt.chatId,
    action,
  });
  if (!result.ok) {
    log.info('cardAction', 'skip-card-send-auth-failed', { scope, action, reason: result.reason });
    log.warn('card-send', 'denied', { scope, action, reason: result.reason });
    return false;
  }
  return true;
}
```

- [ ] **Step 4: Run the new test to verify it passes**

Run: `pnpm vitest run tests/integration/card/card-send-dispatch.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Run the existing callback-dispatch test to verify no regression**

Run: `pnpm vitest run tests/integration/card/callback-dispatch.test.ts`
Expected: PASS (all existing tests still green).

The new `bridge_card.v1.` interception branch ONLY runs when the token prefix is `bridge_card.v1.`. All existing tests use `bridge_cb.v1.` tokens (or no token), so they fall through to the unchanged `cmd` + `__bridge_cb` fallback paths. Path A (bridge self-sent cmd card with bridge_cb.v1 token), path D (agent self-sent cmd card), and path B (active-run callback) are all preserved exactly.

If any existing test FAILS, do NOT change the test — investigate whether the interception branch is incorrectly catching bridge_cb.v1 tokens (it must check `token.startsWith('bridge_card.v1.')` strictly).

- [ ] **Step 6: Run full integration + unit suites**

Run: `pnpm test:unit && pnpm test:integration`
Expected: all pass except the pre-existing `tests/unit/cli/preflight.test.ts` failure (unrelated).

- [ ] **Step 7: Run typecheck**

Run: `pnpm typecheck`
Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add src/card/dispatcher.ts tests/integration/card/card-send-dispatch.test.ts tests/integration/card/callback-dispatch.test.ts
git commit -m "feat(card): dispatcher bridge_card.v1 interception for card-send

Route __bridge_cb payloads with a bridge_card.v1-prefixed token to the
card-send waiter (no active-run check, first-click-wins via tryResolve,
no-waiter silent drop). bridge_cb.v1 tokens and tokenless cmd cards
fall through to the existing cmd / forwardToAgent paths UNCHANGED
(preserves path A/D/B). Add cardSendAuth + cardSendWaiters to
CardDispatchDeps. Part of PR1b (agent-card-callback)."
```

---

## Self-Review

**Spec coverage (PR1b = spec §6.1, with a safer routing refinement):**
- prefix routing (bridge_card.v1 → card-send) → Task 1 (c) ✓
- bridge_card.v1 interception before cmd (so a card-send button with a stray cmd still routes to card-send) → Task 1 (c) ✓
- card-send branch: verifyCardSendToken → tryResolve → no-waiter silent drop + log → Task 1 (c) + test ✓
- bridge_cb.v1 fallback UNCHANGED (path A/D/B preserved) → Task 1 (c) ✓
- stripCardSendMarker called with operator → Task 1 (c) ✓

**Deviation from spec §6.1 (intentional, safer):** spec §6.1 said "give `__bridge_cb` precedence over `cmd`" (route ALL `__bridge_cb` payloads before `cmd`). That would break path A (bridge self-sent cmd cards carrying `cmd` + `__bridge_cb` + a `bridge_cb.v1` token signed with `action:'stop'`) — the bridge_cb.v1 fallback would verify against `action:'agent_callback'` and reject, breaking the existing `stop`/`ws.use` command cards. The implementation instead ONLY intercepts `bridge_card.v1`-prefixed tokens before `cmd`; `bridge_cb.v1` and tokenless payloads fall through to the unchanged paths. This achieves the spec's intent (card-send buttons route to card-send) without breaking path A. The spec should be amended to reflect this refinement (done in a follow-up commit if needed).

**Placeholder scan:** No TBD. Code is complete and precise.

**Type consistency:**
- `CardDispatchDeps.cardSendAuth?: CardSendAuth` + `cardSendWaiters?: CardSendWaiters` match the PR1a exports.
- `verifyCardSendToken` calls `deps.cardSendAuth.verify(token, { resolvedScope, chatId, action })` — matches `CardSendVerifyExpected`.
- `stripCardSendMarker(payload, formValue, { openId, name })` — matches `CardSendOperator`.
- `tryResolve(scope, messageId, stripped)` — matches `CardSendWaiters.tryResolve`.

**Regression risk:** LOW. The new branch only fires for `bridge_card.v1.`-prefixed tokens, which cannot exist before PR1c/d ship (no code signs them yet except PR1a tests). All existing dispatcher tests use `bridge_cb.v1.` tokens or no token, so they skip the new branch entirely.

Plan ready.
