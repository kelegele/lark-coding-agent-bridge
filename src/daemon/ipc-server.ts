import { createServer, type Server, type Socket } from 'node:net';
import { unlink, chmod } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { LarkChannel } from '@larksuite/channel';
import type { CardSendAuth } from '../card/card-send-auth';
import type { CardSendWaiters } from '../card/card-send-waiter';
import { sendCardAndWait, CardSendTimeout } from '../card/card-send-flow';
import {
  decodeFrame, encodeFrame, isAuthFrame, isCardSendRequest,
  type CardSendRequest, type CardSendResponse, type IpcFrame,
} from './ipc-protocol';
import { log } from '../core/logger';

export interface IpcServerOptions {
  socketPath: string;
  secret: string;
  channel: LarkChannel;
  cardSendAuth: CardSendAuth;
  cardSendWaiters: CardSendWaiters;
}

export class IpcServer {
  private readonly opts: IpcServerOptions;
  private server?: Server;

  constructor(opts: IpcServerOptions) { this.opts = opts; }

  async start(): Promise<void> {
    try { await unlink(this.opts.socketPath); } catch { /* ignore */ }
    this.server = createServer((socket) => this.handleConnection(socket));
    // Restrictive umask so the socket file is created 0600 (owner-only). The
    // auth secret is the primary gate, but the file perm is defense-in-depth
    // (spec §5.1) — keeps other users off the socket entirely.
    const oldUmask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.on('error', reject);
        this.server!.listen(this.opts.socketPath, () => {
          log.info('ipc', 'listening', { path: this.opts.socketPath });
          resolve();
        });
      });
    } finally {
      process.umask(oldUmask);
    }
    // Belt-and-suspenders: explicitly chmod the socket (umask doesn't apply
    // uniformly to unix sockets on all platforms). Best-effort — Windows named
    // pipes have no chmod.
    try {
      if (process.platform !== 'win32') {
        await chmod(this.opts.socketPath, 0o600);
      }
    } catch {
      /* best-effort */
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => { this.server!.close(() => resolve()); });
    try { await unlink(this.opts.socketPath); } catch { /* ignore */ }
  }

  private handleConnection(socket: Socket): void {
    let authenticated = false;
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    rl.on('line', async (line: string) => {
      const frame: IpcFrame | undefined = decodeFrame(line);
      if (!frame) { log.warn('ipc', 'bad-frame', { line: line.slice(0, 100) }); return; }
      if (!authenticated) {
        if (isAuthFrame(frame) && frame.secret === this.opts.secret) {
          authenticated = true;
          log.info('ipc', 'auth-ok', { remote: socket.remoteAddress });
        } else {
          log.warn('ipc', 'auth-failed', {});
          socket.end();
        }
        return;
      }
      if (isCardSendRequest(frame)) {
        await this.handleCardSend(socket, frame);
      }
    });
    socket.on('error', (err) => { log.warn('ipc', 'socket-error', { message: err.message }); });
  }

  private async handleCardSend(socket: Socket, req: CardSendRequest): Promise<void> {
    const resolvedScope = req.threadId ? `${req.chatId}:${req.threadId}` : req.chatId;
    try {
      const result = await sendCardAndWait({
        channel: this.opts.channel,
        chatId: req.chatId,
        resolvedScope,
        threadId: req.threadId,
        replyTo: req.replyTo,
        card: req.card,
        cardSendAuth: this.opts.cardSendAuth,
        waiters: this.opts.cardSendWaiters,
        timeoutMs: req.timeoutMs,
      });
      const resp: CardSendResponse = {
        id: req.id,
        ok: true,
        result: { ...result.payload, __message_id: result.messageId },
      };
      socket.write(encodeFrame(resp));
      log.info('ipc', 'card-sent', {
        id: req.id,
        chatId: req.chatId,
        messageId: result.messageId,
        scope: resolvedScope,
      });
    } catch (err) {
      const error = err instanceof CardSendTimeout ? 'timeout' : 'send-failed';
      const message = err instanceof Error ? err.message : String(err);
      const resp: CardSendResponse = { id: req.id, ok: false, error, message };
      socket.write(encodeFrame(resp));
      if (!(err instanceof CardSendTimeout)) {
        log.warn('ipc', 'card-send-failed', { id: req.id, message });
      }
    }
  }
}
