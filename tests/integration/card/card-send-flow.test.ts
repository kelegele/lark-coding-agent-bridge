import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardSendAuth } from '../../../src/card/card-send-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';
import { CardSendTimeout, sendCardAndWait } from '../../../src/card/card-send-flow.js';

const cleanups: Array<() => Promise<void>> = [];

function makeFakeChannel(): LarkChannel & { lastSend: { chatId: string; card: unknown; opts: unknown } | null; lastMessageId: string | null } {
  const ch: any = {
    lastSend: null as { chatId: string; card: unknown; opts: unknown } | null,
    lastMessageId: null as string | null,
    async send(chatId: string, content: { card?: unknown }, opts?: unknown) {
      const messageId = `om_${Math.random().toString(36).slice(2, 10)}`;
      ch.lastMessageId = messageId;
      ch.lastSend = { chatId, card: content.card, opts };
      return { messageId };
    },
  };
  return ch as LarkChannel & typeof ch;
}

async function makeAuth() {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-flow-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const nonceStore = new CallbackNonceStore(join(dir, 'nonces.json'));
  await nonceStore.load();
  let n = 0;
  const auth = new CardSendAuth({ keys: [{ version: 1, secret: 'app-secret' }], nonceStore, now: () => 1_000_000, createNonce: () => `n${n++}` });
  return auth;
}

describe('sendCardAndWait', () => {
  afterEach(async () => { await Promise.all(cleanups.splice(0).map((c) => c())); });

  it('signs buttons, sends the card, and resolves with the click payload', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'choose', choice: 'a' } }] };
    const promise = sendCardAndWait({ channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000 });
    await Promise.resolve();
    expect(channel.lastSend).not.toBeNull();
    const sentCard = channel.lastSend!.card as { elements: Array<{ value: Record<string, unknown> }> };
    expect(sentCard.elements[0]!.value.bridge_token).toMatch(/^bridge_card\.v1\./);
    const messageId = channel.lastMessageId!;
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
    const promise = sendCardAndWait({ channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000 });
    await Promise.resolve();
    vi.advanceTimersByTime(5_001);
    await expect(promise).rejects.toBeInstanceOf(CardSendTimeout);
    vi.useRealTimers();
    expect((waiters as any).map.get('oc_1')).toBeUndefined();
  });

  it('does not register a waiter if channel.send fails', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = { async send() { throw new Error('network'); } } as unknown as LarkChannel;
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    await expect(sendCardAndWait({ channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000 })).rejects.toThrow('network');
    expect((waiters as any).map.get('oc_1')).toBeUndefined();
  });

  it('passes replyTo / threadId send options through to channel.send', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    const promise = sendCardAndWait({ channel, chatId: 'oc_1', resolvedScope: 'oc_1:om_thread', threadId: 'om_thread', replyTo: 'om_thread', card, cardSendAuth: auth, waiters, timeoutMs: 5_000 });
    await Promise.resolve();
    expect(channel.lastSend!.opts).toMatchObject({ replyTo: 'om_thread' });
    waiters.tryResolve('oc_1:om_thread', channel.lastMessageId!, {});
    await promise;
  });

  it('uses ttlMs = timeoutMs + 60s buffer on the signed token', async () => {
    const auth = await makeAuth();
    const waiters = new CardSendWaiters();
    const channel = makeFakeChannel();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    const promise = sendCardAndWait({ channel, chatId: 'oc_1', resolvedScope: 'oc_1', card, cardSendAuth: auth, waiters, timeoutMs: 5_000 });
    await Promise.resolve();
    const sentCard = channel.lastSend!.card as { elements: Array<{ value: Record<string, unknown> }> };
    const token = sentCard.elements[0]!.value.bridge_token as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[2]!, 'base64url').toString());
    expect(payload.exp).toBe(1_065_000); // 1_000_000 + 5_000 + 60_000
    waiters.tryResolve('oc_1', channel.lastMessageId!, {});
    await promise;
  });
});
