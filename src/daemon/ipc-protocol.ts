export const IPC_PROTOCOL_VERSION = 1;

export interface AuthFrame { type: 'auth'; v: number; secret: string; }
export interface CardSendRequest {
  type: 'card.send'; v: number; id: string; chatId: string;
  threadId?: string; replyTo?: string; card: unknown; timeoutMs: number;
}
export type CardSendError = 'timeout' | 'no-daemon' | 'bad-card' | 'send-failed' | 'cancelled' | 'internal';
export interface CardSendSuccessResponse { id: string; ok: true; result: Record<string, unknown>; }
export interface CardSendErrorResponse { id: string; ok: false; error: CardSendError; message: string; }
export type CardSendResponse = CardSendSuccessResponse | CardSendErrorResponse;
export type IpcFrame = AuthFrame | CardSendRequest | CardSendResponse;

export function encodeFrame(frame: IpcFrame): string { return `${JSON.stringify(frame)}\n`; }

export function decodeFrame(line: string): IpcFrame | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(trimmed); } catch { return undefined; }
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
    const req: CardSendRequest = { type: 'card.send', v: raw.v as number, id: raw.id as string, chatId: raw.chatId as string, card: raw.card, timeoutMs: raw.timeoutMs as number };
    if (typeof raw.threadId === 'string') req.threadId = raw.threadId;
    if (typeof raw.replyTo === 'string') req.replyTo = raw.replyTo;
    return req;
  }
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
  return f !== undefined && (f as { type?: string }).type === 'auth';
}
export function isCardSendRequest(f: IpcFrame | undefined): f is CardSendRequest {
  return f !== undefined && (f as { type?: string }).type === 'card.send';
}
export function isCardSendResponse(f: IpcFrame | undefined): f is CardSendResponse {
  if (f === undefined) return false;
  const r = f as unknown as Record<string, unknown>;
  return r.type === undefined && typeof r.id === 'string' && typeof r.ok === 'boolean';
}
