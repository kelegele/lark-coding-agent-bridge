import { describe, expect, it } from 'vitest';
import { resolveIpcEndpoint } from '../../../src/cli/commands/card-endpoint.js';

describe('resolveIpcEndpoint', () => {
  it('prefers env vars', () => {
    const ep = resolveIpcEndpoint({
      env: { LARK_CHANNEL_IPC_SOCKET: '/tmp/env.sock', LARK_CHANNEL_IPC_SECRET: 'env-secret' },
      registryEntry: { ipcSocket: '/tmp/reg.sock', ipcSecret: 'reg-secret' },
    });
    expect(ep).toEqual({ socketPath: '/tmp/env.sock', secret: 'env-secret' });
  });

  it('falls back to registry entry when env is missing', () => {
    const ep = resolveIpcEndpoint({
      env: {},
      registryEntry: { ipcSocket: '/tmp/reg.sock', ipcSecret: 'reg-secret' },
    });
    expect(ep).toEqual({ socketPath: '/tmp/reg.sock', secret: 'reg-secret' });
  });

  it('returns undefined when neither env nor registry has the endpoint', () => {
    expect(resolveIpcEndpoint({ env: {}, registryEntry: undefined })).toBeUndefined();
    expect(
      resolveIpcEndpoint({
        env: {},
        registryEntry: { ipcSocket: undefined, ipcSecret: undefined },
      }),
    ).toBeUndefined();
  });

  it('requires both socketPath and secret', () => {
    expect(
      resolveIpcEndpoint({ env: { LARK_CHANNEL_IPC_SOCKET: '/tmp/x' }, registryEntry: undefined }),
    ).toBeUndefined();
    expect(
      resolveIpcEndpoint({ env: { LARK_CHANNEL_IPC_SECRET: 's' }, registryEntry: undefined }),
    ).toBeUndefined();
  });
});
