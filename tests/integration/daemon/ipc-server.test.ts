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
import {
  encodeFrame,
  decodeFrame,
  isCardSendResponse,
  type CardSendRequest,
  type AuthFrame,
} from '../../../src/daemon/ipc-protocol.js';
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
  return new CardSendAuth({
    keys: [{ version: 1, secret: 'app-secret' }],
    nonceStore,
    now: () => 1_000_000,
    createNonce: () => `n${n++}`,
  });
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
      expect(resp.result).toMatchObject({ choice: 'a', __operator: { openId: 'ou_alice', name: 'Alice' } });
      expect(resp.result.__message_id).toMatch(/^om_/);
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

    const lines = await sendFrames(path, [
      { type: 'auth', v: 1, secret: 'wrong' } as AuthFrame,
      { type: 'card.send', v: 1, id: 'r', chatId: 'oc', card: {}, timeoutMs: 100 } as CardSendRequest,
    ]);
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
