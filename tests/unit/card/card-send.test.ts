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
    expect(auth.verify(token, { resolvedScope: 'oc_1', chatId: 'oc_1', action: 'card_send' }).ok).toBe(true);
  });

  it('handles scope with threadId (topic groups)', async () => {
    const auth = await makeAuth();
    const card = { elements: [{ tag: 'button', value: { __bridge_cb: true, action: 'a' } }] };
    const signed = signCardButtons(card, auth, 'oc_1:om_thread', 'oc_1', 60_000) as typeof card;
    const v = signed.elements[0]!.value as Record<string, unknown>;
    expect(auth.verify(v.bridge_token as string, { resolvedScope: 'oc_1:om_thread', chatId: 'oc_1', action: 'a' }).ok).toBe(true);
    expect(auth.verify(v.bridge_token as string, { resolvedScope: 'oc_1', chatId: 'oc_1', action: 'a' }).ok).toBe(false);
  });

  it('does not mutate the input card', async () => {
    const auth = await makeAuth();
    const card = {
      elements: [
        { tag: 'button', value: { __bridge_cb: true, action: 'a', choice: 'x' } },
        { tag: 'button', value: { cmd: 'ws.use' } },
      ],
    };
    const snapshot = structuredClone(card);
    const signed = signCardButtons(card, auth, 'oc_1', 'oc_1', 60_000);
    // Input card is unchanged — no bridge_token leaked onto the original.
    expect(card).toEqual(snapshot);
    // Output is a different object with the token filled in.
    expect(signed).not.toBe(card);
    const signedBtn = (signed as typeof card).elements[0]!.value as Record<string, unknown>;
    const inputBtn = card.elements[0]!.value as Record<string, unknown>;
    expect(signedBtn.bridge_token).toMatch(/^bridge_card\.v1\./);
    expect(inputBtn.bridge_token).toBeUndefined();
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
