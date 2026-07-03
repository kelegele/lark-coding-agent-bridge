export interface IpcEndpoint {
  socketPath: string;
  secret: string;
}

export interface ResolveIpcEndpointInput {
  env: Record<string, string | undefined>;
  registryEntry?: { ipcSocket?: string; ipcSecret?: string } | undefined;
}

export function resolveIpcEndpoint(input: ResolveIpcEndpointInput): IpcEndpoint | undefined {
  const envSocket = input.env.LARK_CHANNEL_IPC_SOCKET;
  const envSecret = input.env.LARK_CHANNEL_IPC_SECRET;
  if (envSocket && envSecret) return { socketPath: envSocket, secret: envSecret };
  const regSocket = input.registryEntry?.ipcSocket;
  const regSecret = input.registryEntry?.ipcSecret;
  if (regSocket && regSecret) return { socketPath: regSocket, secret: regSecret };
  return undefined;
}
