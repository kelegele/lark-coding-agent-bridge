import type { LarkChannel } from '@larksuite/channel';
import type { CardSendAuth } from './card-send-auth';
import type { CardSendWaiters } from './card-send-waiter';
import { signCardButtons } from './card-send';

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
  resolvedScope: string;
  threadId?: string;
  replyTo?: string;
  card: unknown;
  cardSendAuth: CardSendAuth;
  waiters: CardSendWaiters;
  timeoutMs: number;
}

export interface SendCardAndWaitResult {
  messageId: string;
  payload: Record<string, unknown>;
}

export async function sendCardAndWait(opts: SendCardAndWaitOptions): Promise<SendCardAndWaitResult> {
  const ttlMs = opts.timeoutMs + TOKEN_BUFFER_MS;
  const signedCard = signCardButtons(opts.card, opts.cardSendAuth, opts.resolvedScope, opts.chatId, ttlMs) as object;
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
      reject: (err) => { clearTimeout(timer); opts.waiters.delete(opts.resolvedScope, messageId); reject(err); },
      timer,
      firstClickWon: false,
      card: signedCard,
    });
  });
}
