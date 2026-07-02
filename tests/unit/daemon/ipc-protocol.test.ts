import { describe, expect, it } from 'vitest';
import {
  encodeFrame, decodeFrame, isAuthFrame, isCardSendRequest, isCardSendResponse,
  type CardSendRequest, type CardSendResponse, type AuthFrame,
} from '../../../src/daemon/ipc-protocol.js';

describe('ipc-protocol', () => {
  it('encodes a frame as one NDJSON line', () => {
    const line = encodeFrame({ type: 'auth', v: 1, secret: 's1' } satisfies AuthFrame);
    expect(line).toBe('{"type":"auth","v":1,"secret":"s1"}\n');
    expect(line.endsWith('\n')).toBe(true);
  });
  it('decodes a valid NDJSON line into a frame', () => {
    const frame = decodeFrame('{"type":"card.send","v":1,"id":"r1","chatId":"oc_1","card":{},"timeoutMs":1000}');
    expect(isCardSendRequest(frame)).toBe(true);
    if (isCardSendRequest(frame)) { expect(frame.id).toBe('r1'); expect(frame.chatId).toBe('oc_1'); expect(frame.timeoutMs).toBe(1000); }
  });
  it('returns undefined for non-JSON / empty lines', () => {
    expect(decodeFrame('')).toBeUndefined(); expect(decodeFrame('not json')).toBeUndefined(); expect(decodeFrame('   \n')).toBeUndefined();
  });
  it('returns undefined for frames missing required fields', () => {
    expect(decodeFrame('{"type":"card.send"}')).toBeUndefined();
    expect(decodeFrame('{"type":"auth"}')).toBeUndefined();
    expect(decodeFrame('{"type":"card.send","v":1}')).toBeUndefined();
  });
  it('rejects frames with wrong version', () => {
    expect(decodeFrame('{"type":"auth","v":2,"secret":"s"}')).toBeUndefined();
    expect(decodeFrame('{"type":"card.send","v":2,"id":"r","chatId":"oc","card":{},"timeoutMs":1}')).toBeUndefined();
  });
  it('isAuthFrame / isCardSendRequest / isCardSendResponse type-guards', () => {
    const auth = decodeFrame('{"type":"auth","v":1,"secret":"s"}');
    expect(isAuthFrame(auth)).toBe(true);
    const req = decodeFrame('{"type":"card.send","v":1,"id":"r1","chatId":"oc_1","card":{"x":1},"timeoutMs":5000}');
    expect(isCardSendRequest(req)).toBe(true);
    const resp = decodeFrame('{"id":"r1","ok":true,"result":{"choice":"a"}}');
    expect(isCardSendResponse(resp)).toBe(true);
    const errResp = decodeFrame('{"id":"r1","ok":false,"error":"timeout","message":"60s"}');
    expect(isCardSendResponse(errResp)).toBe(true);
    if (isCardSendResponse(errResp) && !errResp.ok) { expect(errResp.error).toBe('timeout'); }
  });
  it('encodeFrame + decodeFrame round-trips a card.send request', () => {
    const req: CardSendRequest = { type: 'card.send', v: 1, id: 'r1', chatId: 'oc_1', card: { body: { elements: [] } }, timeoutMs: 300_000 };
    const decoded = decodeFrame(encodeFrame(req).replace(/\n$/, ''));
    expect(isCardSendRequest(decoded)).toBe(true);
    if (isCardSendRequest(decoded)) { expect(decoded.id).toBe('r1'); expect(decoded.timeoutMs).toBe(300_000); }
  });
  it('encodes a card.send response (success and error)', () => {
    const ok: CardSendResponse = { id: 'r1', ok: true, result: { choice: 'a' } };
    expect(encodeFrame(ok)).toBe('{"id":"r1","ok":true,"result":{"choice":"a"}}\n');
    const err: CardSendResponse = { id: 'r1', ok: false, error: 'timeout', message: '300s' };
    expect(encodeFrame(err)).toBe('{"id":"r1","ok":false,"error":"timeout","message":"300s"}\n');
  });
  it('card.send request carries optional threadId / replyTo', () => {
    const f = decodeFrame('{"type":"card.send","v":1,"id":"r","chatId":"oc","card":{},"timeoutMs":1,"threadId":"om_root","replyTo":"om_x"}');
    expect(isCardSendRequest(f)).toBe(true);
    if (isCardSendRequest(f)) { expect(f.threadId).toBe('om_root'); expect(f.replyTo).toBe('om_x'); }
  });
});
