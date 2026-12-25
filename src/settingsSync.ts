import type { App } from 'obsidian';
import type { SyncApi } from './sync/api';
import { sha256 } from './sync/merge';
import { SETTINGS_FILES, SETTINGS_MAX_BYTES, isSyncedSettingsName } from '@shared/protocol';

export { isSyncedSettingsName };

export type SettingsSyncResult = { pulled: number; pushed: number } | { planRequired: string } | { error: string };

async function localNames(app: App): Promise<string[]> {
  const adapter = app.vault.adapter;
  const dir = app.vault.configDir;
  const out: string[] = [];
  for (const n of SETTINGS_FILES) if (await adapter.exists(`${dir}/${n}`)) out.push(n);
  if (await adapter.exists(`${dir}/snippets`)) {
    for (const f of (await adapter.list(`${dir}/snippets`)).files) {
      const name = `snippets/${f.split('/').pop() ?? ''}`;
      if (isSyncedSettingsName(name)) out.push(name);
    }
  }
  return out;
}

export type Decision = 'pull' | 'push' | 'same' | 'none';

export function decide(local: string | null, remote: { hash: string; updatedAt: number } | undefined, base: string | undefined, localMtime: number): Decision {
  if (local && remote && local === remote.hash) return 'same';
  const localChanged = local !== null && local !== base;
  const remoteChanged = !!remote && remote.hash !== base;
  if (remoteChanged && localChanged) return remote && remote.updatedAt > localMtime ? 'pull' : 'push';
  if (remoteChanged) return 'pull';
  if (localChanged) return 'push';
  return 'none';
}

export async function syncSettings(app: App, api: SyncApi, hashes: Record<string, string>): Promise<SettingsSyncResult> {
  const listed = await api.settingsList();
  if (!listed) return { error: 'Settings could not sync. Nimbus will try again later.' };
  if ('planRequired' in listed) return listed;
  const adapter = app.vault.adapter;
  const dir = app.vault.configDir;
  const remote = new Map(listed.files.filter((f) => isSyncedSettingsName(f.name)).map((f) => [f.name, f]));
  const names = new Set([...await localNames(app), ...remote.keys()]);
  let pulled = 0;
  let pushed = 0;
  for (const name of names) {
    const path = `${dir}/${name}`;
    const exists = await adapter.exists(path);
    const content = exists ? await adapter.read(path) : null;
    const local = content === null ? null : await sha256(content);
    const r = remote.get(name);
    const base = hashes[name];
    const mtime = exists ? (await adapter.stat(path))?.mtime ?? 0 : 0;
    const d = decide(local, r, base, mtime);
    if (d === 'same' && local) { hashes[name] = local; continue; }
    if (d === 'pull' && r) {
      const text = await api.settingsGet(name);
      if (text === null) continue;
      if (name.startsWith('snippets/') && !(await adapter.exists(`${dir}/snippets`))) await adapter.mkdir(`${dir}/snippets`);
      await adapter.write(path, text);
      hashes[name] = await sha256(text);
      pulled += 1;
    } else if (d === 'push' && content !== null && local && content.length <= SETTINGS_MAX_BYTES) {
      if (await api.settingsPut(name, content)) {
        hashes[name] = local;
        pushed += 1;
      }
    }
  }
  return { pulled, pushed };
}
