import { requestUrl } from 'obsidian';
import type {
  BulkContentResponse,
  ConflictResponse,
  ContentEntry,
  ListEntry,
  PushResponse,
  RenameResponse,
} from '@shared/protocol';
import { isConflict } from '@shared/protocol';
import type { ManualBackups } from '../format';
import { reasonFor } from './errors';

export type CloudBackup = { id: string; date: string; takenAt?: number; notes: number; bytes: number; source?: 'auto' | 'manual' };
export type CloudBackups = { backups: CloudBackup[]; manual?: ManualBackups };
export type SettingsFile = { name: string; hash: string; updatedAt: number };
export type ApiError = { status: number; message: string };
export type PushOutcome = { ok: PushResponse } | { conflict: ConflictResponse } | { error: ApiError };

function failReason(status: number, data: unknown): string {
  return reasonFor(status, (data as { error?: unknown } | null)?.error);
}

export class SyncApi {
  constructor(private baseUrl: () => string, private token: () => string, private deviceId: () => string) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.token()}`, 'x-nimbus-device': this.deviceId(), ...extra };
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
    let res;
    try {
      res = await requestUrl({
        url: this.baseUrl() + path,
        method,
        headers: this.headers(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        body: body === undefined ? undefined : JSON.stringify(body),
        throw: false,
      });
    } catch {
      return { status: 0, data: null };
    }
    let data: T | null = null;
    try {
      data = res.json as T;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  async content(path: string): Promise<ContentEntry | null> {
    const r = await this.json<ContentEntry>('GET', `/realtime/content?path=${encodeURIComponent(path)}`);
    return r.status === 200 ? r.data : null;
  }

  async bulk(paths: string[]): Promise<ContentEntry[] | null> {
    const r = await this.json<BulkContentResponse>('POST', '/realtime/content/bulk', { paths });
    return r.status === 200 && r.data ? r.data.notes : null;
  }

  async push(path: string, content: string, noteId: string | undefined, baseHash: string | null): Promise<PushOutcome> {
    const r = await this.json<PushResponse | ConflictResponse>('POST', '/realtime/push', {
      path, content, noteId, baseHash: baseHash ?? undefined, deviceId: this.deviceId(),
    });
    if (r.status === 200 && r.data && 'seq' in r.data) return { ok: r.data };
    if (r.status === 409 && isConflict(r.data)) return { conflict: r.data };
    return { error: { status: r.status, message: failReason(r.status, r.data) } };
  }

  async remove(path: string, noteId: string | undefined): Promise<{ ok: true } | { error: string }> {
    const r = await this.json<{ seq: number }>('POST', '/realtime/delete', { path, noteId, deviceId: this.deviceId() });
    return r.status === 200 ? { ok: true } : { error: failReason(r.status, r.data) };
  }

  async rename(fromPath: string, toPath: string, noteId: string | undefined): Promise<RenameResponse | { error: string }> {
    const r = await this.json<RenameResponse>('POST', '/realtime/rename', { fromPath, toPath, noteId, deviceId: this.deviceId() });
    return r.status === 200 && r.data ? r.data : { error: failReason(r.status, r.data) };
  }

  async probe(): Promise<'ok' | 'unauthorized' | 'down'> {
    try {
      const r = await this.json<unknown>('GET', '/realtime/list');
      if (r.status === 401) return 'unauthorized';
      return r.status === 200 ? 'ok' : 'down';
    } catch {
      return 'down';
    }
  }

  async list(): Promise<ListEntry[] | null> {
    const r = await this.json<ListEntry[]>('GET', '/realtime/list');
    return r.status === 200 && Array.isArray(r.data) ? r.data : null;
  }

  async putBlob(path: string, bytes: ArrayBuffer, noteId: string | undefined, baseHash: string | null): Promise<{ hash: string } | { tooLarge: string } | { conflict: string } | { error: string }> {
    const q = `path=${encodeURIComponent(path)}&deviceId=${encodeURIComponent(this.deviceId())}${baseHash === null ? '' : `&baseHash=${encodeURIComponent(baseHash)}`}${noteId ? `&noteId=${encodeURIComponent(noteId)}` : ''}`;
    let res;
    try {
      res = await requestUrl({
        url: `${this.baseUrl()}/realtime/blob?${q}`,
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/octet-stream' }),
        body: bytes,
        throw: false,
      });
    } catch {
      return { error: failReason(0, null) };
    }
    if (res.status === 413) {
      let error = '';
      try { const e = (res.json as { error?: unknown })?.error; error = typeof e === 'string' ? e : ''; } catch { error = ''; }
      return { tooLarge: error };
    }
    if (res.status === 409) return { conflict: String((res.json as { hash?: string })?.hash ?? '') };
    if (res.status !== 200) {
      let data: unknown = null;
      try { data = res.json; } catch { data = null; }
      return { error: failReason(res.status, data) };
    }
    const data = res.json as { hash: string };
    return { hash: data.hash };
  }

  async backups(): Promise<CloudBackups | null> {
    const r = await this.json<CloudBackups>('GET', '/realtime/backups');
    return r.status === 200 && Array.isArray(r.data?.backups) ? r.data : null;
  }

  async backupNow(): Promise<{ created: boolean; manual?: ManualBackups } | { error: string; manual?: ManualBackups }> {
    const r = await this.json<{ created: boolean; manual?: ManualBackups }>('POST', '/realtime/backups', {});
    if (r.status === 200 && r.data) return r.data;
    if (r.status === 0) return { error: 'You are offline. Try again when you are back online.' };
    if (r.status === 404) return { error: 'Your Nimbus server cannot do this yet. Daily backups still run.' };
    const refused = r.data as { error?: unknown; manual?: ManualBackups } | null;
    const spoken = [409, 429, 503].includes(r.status) && typeof refused?.error === 'string';
    return { error: spoken ? String(refused?.error) : failReason(r.status, r.data), manual: refused?.manual };
  }

  async backupNotes(id: string): Promise<{ path: string; size: number }[] | null> {
    const r = await this.json<{ notes?: { path: string; size: number }[] }>('GET', `/realtime/backups/${encodeURIComponent(id)}/notes`);
    return r.status === 200 && Array.isArray(r.data?.notes) ? r.data.notes : null;
  }

  async restoreBackup(id: string, paths?: string[]): Promise<{ restored: number } | { error: string }> {
    const r = await this.json<{ restored?: number }>('POST', `/realtime/backups/${encodeURIComponent(id)}/restore`, paths ? { paths } : {});
    return r.status === 200 ? { restored: r.data?.restored ?? 0 } : { error: failReason(r.status, r.data) };
  }

  async settingsList(): Promise<{ files: SettingsFile[] } | { planRequired: string } | null> {
    const r = await this.json<{ files?: SettingsFile[]; error?: string }>('GET', '/realtime/settings');
    if (r.status === 402) return { planRequired: typeof r.data?.error === 'string' ? r.data.error : 'Settings sync is on the Plus and Pro plans.' };
    return r.status === 200 && Array.isArray(r.data?.files) ? { files: r.data.files } : null;
  }

  async settingsGet(name: string): Promise<string | null> {
    try {
      const res = await requestUrl({ url: `${this.baseUrl()}/realtime/settings/${name.split('/').map(encodeURIComponent).join('/')}`, headers: this.headers(), throw: false });
      return res.status === 200 ? res.text : null;
    } catch {
      return null;
    }
  }

  async settingsPut(name: string, content: string): Promise<boolean> {
    try {
      const res = await requestUrl({
        url: `${this.baseUrl()}/realtime/settings/${name.split('/').map(encodeURIComponent).join('/')}`,
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'text/plain; charset=utf-8' }),
        body: content,
        throw: false,
      });
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  async getBlob(path: string): Promise<{ bytes: ArrayBuffer; hash: string } | null> {
    let res;
    try {
      res = await requestUrl({
        url: `${this.baseUrl()}/realtime/blob?path=${encodeURIComponent(path)}`,
        headers: this.headers(),
        throw: false,
      });
    } catch {
      return null;
    }
    if (res.status !== 200) return null;
    const hash = Object.entries(res.headers).find(([name]) => name.toLowerCase() === 'x-content-hash')?.[1];
    return { bytes: res.arrayBuffer, hash: hash ?? '' };
  }
}
