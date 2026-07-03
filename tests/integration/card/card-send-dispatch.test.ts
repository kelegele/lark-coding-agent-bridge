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
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

async function createHarness(opts: { chatMode?: 'p2p' | 'group' | 'topic' } = {}) {
  const tmp = await createTmpProfile('card-send-dispatch-test-');
  const channel = createFakeChannel();
  const chatModeCache = {
    resolve: async () => (opts.chatMode ?? 'group') as 'p2p' | 'group' | 'topic',
  } as unknown as ChatModeCache;
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'app-id', secret: 'app-secret', tenant: 'feishu' } },
    access: { allowedChats: ['oc_group'] },
  });
  const controls: Controls = {
    profile: 'claude',
    profileConfig,
    botOwnerId: 'ou_owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: `${tmp.profile}/config.json`,
    cfg: profileConfig,
    processId: 'proc-1',
  } as unknown as Controls;
  const sessions = new SessionStore(`${tmp.profile}/sessions.json`);
  const workspaces = new WorkspaceStore(`${tmp.profile}/workspaces.json`);
  const activeRuns = new ActiveRuns();
  const pending = new PendingQueue(60_000, () => {});
  const agent = new FakeAgentAdapter();

  const nonceStore = new CallbackNonceStore(`${tmp.profile}/callback-nonces.json`);
  await nonceStore.load();
  const callbackAuth = new CallbackAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => 'cb-nonce',
  });
  const cardSendAuth = new CardSendAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => 'card-nonce',
  });
  const cardSendWaiters = new CardSendWaiters();

  cleanups.push(async () => {
    pending.cancelAll();
    await Promise.all([sessions.flush(), workspaces.flush(), nonceStore.flush()]);
    await tmp.cleanup();
  });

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
      channel: channel as unknown as Parameters<typeof handleCardAction>[0]['channel'],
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
    if (overrides.nonce) {
      // The default createNonce returns a constant; allow tests to vary it by
      // rebuilding a one-off auth with a custom nonce generator.
      const oneOff = new CardSendAuth({
        keys: [{ version: 1, secret: 'app-secret' }],
        nonceStore,
        now: () => 1_000_000,
        createNonce: () => overrides.nonce ?? 'card-nonce',
      });
      return oneOff.sign({
        resolvedScope: overrides.scope ?? chatId,
        chatId: overrides.chatId ?? chatId,
        action,
        ttlMs: 60_000,
      });
    }
    return cardSendAuth.sign({
      resolvedScope: overrides.scope ?? chatId,
      chatId: overrides.chatId ?? chatId,
      action,
      ttlMs: 60_000,
    });
  }

  return {
    tmp, channel, chatModeCache, profileConfig, controls, sessions, workspaces, activeRuns,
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
      resolve, reject, timer: setTimeout(() => {}, 100_000), firstClickWon: false, card: {},
    });

    await h.dispatch({
      __bridge_cb: true,
      action: 'choose',
      choice: 'a',
      bridge_token: h.cardToken('choose', { nonce: 'n1' }),
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ choice: 'a', __operator: { openId: 'ou_owner', name: 'Owner' } }),
    );
    expect(h.cardSendWaiters.get('oc_group', 'om_card')).toBeUndefined();
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('drops silently when a valid card-send token has no waiter (daemon restarted / clicked after timeout)', async () => {
    const h = await createHarness();
    await h.dispatch({
      __bridge_cb: true,
      action: 'choose',
      choice: 'a',
      bridge_token: h.cardToken('choose', { nonce: 'n2' }),
    });
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('does not resolve the waiter when the bridge_card.v1 token is tampered', async () => {
    const h = await createHarness();
    const resolve = vi.fn();
    h.cardSendWaiters.set('oc_group', 'om_card', {
      resolve, reject: vi.fn(), timer: setTimeout(() => {}, 100_000), firstClickWon: false, card: {},
    });
    const token = h.cardToken('choose', { nonce: 'n3' });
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
      resolve, reject: vi.fn(), timer: setTimeout(() => {}, 100_000), firstClickWon: false, card: {},
    });
    await h.dispatch({
      __bridge_cb: true,
      cmd: 'stop',
      action: 'choose',
      bridge_token: h.cardToken('choose', { nonce: 'n4' }),
    });
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
