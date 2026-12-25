import { App } from 'obsidian';
import { Snapshot } from './types';

export function cleanSnapshot(app: App, data: Snapshot | undefined): Snapshot {
  const raw = data || {};
  const configDir = app.vault.configDir;
  for (const key of Object.keys(raw)) {
    if (key.startsWith(configDir)) delete raw[key];
  }
  return raw;
}
