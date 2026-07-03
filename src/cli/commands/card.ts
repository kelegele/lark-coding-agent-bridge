import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { resolveIpcEndpoint, type IpcEndpoint } from './card-endpoint.js';
import {
  decodeFrame,
  encodeFrame,
  isCardSendResponse,
  type AuthFrame,
  type CardSendRequest,
  type CardSendResponse,
} from '../../daemon/ipc-protocol.js';
import { readAndPrune } from '../../runtime/registry.js';
import { readActiveProfile } from '../../config/profile-store.js';
import { paths } from '../../config/paths.js';

export { resolveIpcEndpoint } from './card-endpoint.js';

export interface CardSendCliOptions {
  chatId: string;
  cardPath: string; // path or '-' for stdin
  timeoutSec?: number;
  profile?: string;
}

export async function runCardSend(opts: CardSendCliOptions): Promise<void> {
  const timeoutSec = opts.timeoutSec ?? 300;
  if (timeoutSec > 3600) {
    console.error('timeout exceeds 3600s max');
    process.exit(1);
  }
  const timeoutMs = timeoutSec * 1000;

  // Read card JSON.
  let cardText: string;
  if (opts.cardPath === '-') {
    cardText = await readAllStdin();
  } else {
    cardText = await readFile(opts.cardPath, 'utf8');
  }
  let card: unknown;
  try {
    card = JSON.parse(cardText);
  } catch (err) {
    console.error(`bad card JSON: ${(err as Error).message}`);
    process.exit(2);
  }

  // Resolve endpoint.
  const profile = opts.profile ?? (await readActiveProfile(paths.rootDir)) ?? 'claude';
  const entries = readAndPrune();
  const registryEntry = entries.find((e) => e.profileName === profile);
  const endpoint = resolveIpcEndpoint({ env: process.env, registryEntry });
  if (!endpoint) {
    console.error(
      `no daemon IPC endpoint for profile "${profile}". Is the bridge running? (lark-channel-bridge status)`,
    );
    process.exit(1);
  }

  // Send request + read response.
  const req: CardSendRequest = {
    type: 'card.send',
    v: 1,
    id: `cli-${Date.now()}`,
    chatId: opts.chatId,
    card,
    timeoutMs,
  };
  const authFrame: AuthFrame = { type: 'auth', v: 1, secret: endpoint.secret };

  try {
    const resp = await sendAndReceive(endpoint, authFrame, req);
    if (resp.ok) {
      process.stdout.write(`${JSON.stringify(resp.result)}\n`);
      process.exit(0);
    }
    console.error(`card send failed: ${resp.error}: ${resp.message}`);
    process.exit(resp.error === 'timeout' ? 124 : 1);
  } catch (err) {
    console.error(`card send error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function sendAndReceive(
  endpoint: IpcEndpoint,
  authFrame: AuthFrame,
  req: CardSendRequest,
): Promise<CardSendResponse> {
  return new Promise((resolve, reject) => {
    const sock = connect(endpoint.socketPath);
    // CLI socket waits as long as the daemon does (timeoutMs) + a 10s buffer
    // for the click-resolve + IPC round-trip. The old fixed 5s timeout killed
    // the socket before the user could click, surfacing as a bogus "connect
    // timeout" while the daemon kept waiting.
    const timeout = setTimeout(() => {
      sock.destroy();
      reject(new Error('response timeout'));
    }, req.timeoutMs + 10_000);
    let buf = '';
    sock.on('connect', () => {
      sock.write(encodeFrame(authFrame));
      sock.write(encodeFrame(req));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        const frame = decodeFrame(line);
        if (isCardSendResponse(frame)) {
          clearTimeout(timeout);
          sock.end();
          resolve(frame);
        }
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      data += c;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
