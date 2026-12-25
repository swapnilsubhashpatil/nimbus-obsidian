import { App, Platform, normalizePath } from 'obsidian';
import type { ServerMessage } from '@shared/protocol';

export const DEFAULT_BASE = 'https://nimbus.heyswapnil.in';

export type HelloInfo = Extract<ServerMessage, { type: 'hello' }>;

export function platformId(): string {
  if (Platform.isAndroidApp) return 'android';
  if (Platform.isIosApp) return Platform.isTablet ? 'ipados' : 'ios';
  if (Platform.isMacOS) return 'macos';
  if (Platform.isWin) return 'windows';
  if (Platform.isLinux) return 'linux';
  return Platform.isMobile ? 'mobile' : 'desktop';
}

export function openExternal(url: string): void {
  if (Platform.isDesktopApp) {
    try {
      const req = (window as unknown as { require?: (m: string) => { shell?: { openExternal(u: string): Promise<void> } } }).require;
      const shell = req?.('electron')?.shell;
      if (shell) {
        void shell.openExternal(url);
        return;
      }
    } catch {
      window.open(url);
      return;
    }
  }
  window.open(url);
}

type AppInternals = {
  internalPlugins?: { plugins?: Record<string, { enabled?: boolean }> };
  plugins?: { enabledPlugins?: Set<string> };
};

export function otherSyncTools(app: App): string[] {
  const internals = app as unknown as AppInternals;
  const found: string[] = [];
  if (internals.internalPlugins?.plugins?.sync?.enabled) found.push('Obsidian Sync');
  const enabled = internals.plugins?.enabledPlugins;
  if (enabled?.has('remotely-save')) found.push('Remotely Save');
  if (enabled?.has('obsidian-livesync')) found.push('Self-hosted LiveSync');
  if (enabled?.has('obsidian-git')) found.push('the Git plugin');
  const adapter = app.vault.adapter as unknown as { getBasePath?: () => string; basePath?: string };
  let base = '';
  try {
    base = adapter.getBasePath?.() ?? adapter.basePath ?? '';
  } catch {
    base = '';
  }
  if (/Mobile Documents|iCloud/i.test(base)) found.push('iCloud Drive');
  return found;
}

export function otherSyncWarning(tools: string[]): string | null {
  if (!tools.length) return null;
  const names = tools.length === 1 ? tools[0] : `${tools.slice(0, -1).join(', ')} and ${tools[tools.length - 1]}`;
  const lead = names.charAt(0).toUpperCase() + names.slice(1);
  return `${lead} also ${tools.length === 1 ? 'syncs' : 'sync'} this vault. Use one sync tool per vault, or notes can be duplicated or overwritten.`;
}

const VAULT_ID_PATH = '.nimbus/vault-id';

export async function readVaultId(app: App): Promise<string | null> {
  const adapter = app.vault.adapter;
  try {
    if (!(await adapter.exists(VAULT_ID_PATH))) return null;
    const id = (await adapter.read(VAULT_ID_PATH)).trim();
    return id || null;
  } catch {
    return null;
  }
}

export async function writeVaultId(app: App, id: string): Promise<void> {
  const adapter = app.vault.adapter;
  if (!(await adapter.exists('.nimbus'))) await adapter.mkdir('.nimbus');
  await adapter.write(normalizePath(VAULT_ID_PATH), id);
}
