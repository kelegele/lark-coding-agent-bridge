import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { withProfileAndAppLocks } from '../../../src/runtime/locks';
import {
  readAndPrune,
  register,
  unregister,
  updateEntry,
  type ProcessEntry,
} from '../../../src/runtime/registry';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await import('node:fs/promises').then((fs) =>
    fs.mkdtemp(join(tmpdir(), 'bridge-registry-')),
  );
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('process registry', () => {
  it('read path does not prune or rewrite stale entries', async () => {
    const root = await makeRoot();
    const registryFile = join(root, 'registry', 'processes.json');
    const body = {
      entries: [
        entry({ id: 'dead', pid: 999_999_999, profileName: 'claude', agentKind: 'claude' }),
        entry({ id: 'self', pid: process.pid, profileName: 'codex', agentKind: 'codex' }),
      ],
    };
    await writeJson(registryFile, body);
    const before = await readFile(registryFile, 'utf8');

    const live = readAndPrune(registryFile);

    expect(live.map((item) => item.id)).toEqual(['dead', 'self']);
    expect(await readFile(registryFile, 'utf8')).toBe(before);
  });

  it('write path prunes entries with stale profile/app locks and records profile plus agent identity', async () => {
    const root = await makeRoot();
    const registryFile = join(root, 'registry', 'processes.json');
    await writeJson(registryFile, {
      entries: [entry({ id: 'dead', pid: 999_999_999, profileName: 'claude', agentKind: 'claude' })],
    });

    const registered = await register({
      appId: 'cli_test',
      tenant: 'feishu',
      configPath: join(root, 'config.json'),
      version: '0.1.32',
      profileName: 'codex-dev',
      agentKind: 'codex',
      registryFile,
    });

    const persisted = JSON.parse(await readFile(registryFile, 'utf8')) as { entries: ProcessEntry[] };
    expect(persisted.entries).toHaveLength(1);
    expect(persisted.entries[0]).toMatchObject({
      id: registered.id,
      appId: 'cli_test',
      tenant: 'feishu',
      profileName: 'codex-dev',
      agentKind: 'codex',
      pid: process.pid,
    });

    await unregister(registered.id, registryFile);
  });

  it('updateEntry persists ipcSocket and ipcSecret', async () => {
    const root = await makeRoot();
    const registryFile = join(root, 'registry', 'processes.json');
    const target = entry({ id: 'ipc1', profileName: 'claude', appId: 'cli_ipc', agentKind: 'claude' });
    await writeJson(registryFile, { entries: [target] });

    const lockedPaths = resolveAppPaths({ rootDir: root, profile: 'claude' });
    await withProfileAndAppLocks(lockedPaths, 'cli_ipc', 'claude', async () => {
      await updateEntry('ipc1', { ipcSocket: '/tmp/ipc.sock', ipcSecret: 'secret123' }, registryFile);
    });

    const live = readAndPrune(registryFile);
    const found = live.find((e) => e.id === 'ipc1');
    expect(found).toBeDefined();
    expect(found?.ipcSocket).toBe('/tmp/ipc.sock');
    expect(found?.ipcSecret).toBe('secret123');
  });

  it('updateEntry without ipc fields does not clear existing ones', async () => {
    const root = await makeRoot();
    const registryFile = join(root, 'registry', 'processes.json');
    const target = entry({ id: 'ipc2', profileName: 'claude', appId: 'cli_ipc2', agentKind: 'claude' });
    await writeJson(registryFile, { entries: [target] });

    const lockedPaths = resolveAppPaths({ rootDir: root, profile: 'claude' });
    await withProfileAndAppLocks(lockedPaths, 'cli_ipc2', 'claude', async () => {
      await updateEntry('ipc2', { ipcSocket: '/tmp/ipc2.sock', ipcSecret: 'secret456' }, registryFile);
      await updateEntry('ipc2', { botName: 'bot' }, registryFile);
    });

    const live = readAndPrune(registryFile);
    const found = live.find((e) => e.id === 'ipc2');
    expect(found).toBeDefined();
    expect(found?.ipcSocket).toBe('/tmp/ipc2.sock');
    expect(found?.ipcSecret).toBe('secret456');
    expect(found?.botName).toBe('bot');
  });
});

function entry(overrides: Partial<ProcessEntry>): ProcessEntry {
  return {
    id: 'id',
    pid: process.pid,
    appId: 'cli_test',
    tenant: 'feishu',
    configPath: '/tmp/config.json',
    startedAt: new Date().toISOString(),
    version: '0.1.32',
    profileName: 'claude',
    agentKind: 'claude',
    ...overrides,
  };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
