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

  /**
   * Sign a card-send token. `ttlMs` is the token's full lifetime — callers
   * MUST include any wait-buffer so the token outlives the click-wait window.
   * The daemon handler (PR1c) passes `timeoutMs + 60_000` (see spec §4.1).
   */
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
