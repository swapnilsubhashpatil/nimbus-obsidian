import { App, TFile, TFolder, TAbstractFile, Notice } from 'obsidian';
import type { Editor, EditorChange, MarkdownView } from 'obsidian';
import type { Change, ListEntry } from '@shared/protocol';
import { MAX_BLOB_BYTES, NOTE_EXTENSIONS, SYNC_PAGE } from '@shared/protocol';
import type { Conflict, NeoSettings, OpType, PendingOps, Snapshot, SyncPhase, SyncProgress } from '../types';
import { SyncApi } from './api';
import { BaseStore } from './base';
import { DmpCtor, applyPatch, merge3, sha256 } from './merge';

export type EngineEvents = {
  onProgress: (p: SyncProgress) => void;
  onConflict: (c: Conflict) => void;
  onConflictUpdated: (c: Conflict) => void;
  onSaveState: (s: 'saving' | 'saved' | 'idle') => void;
  onSeq: (seq: number) => void;
  onMore: (seq: number) => void;
  persist: () => Promise<void>;
};

export type EngineState = {
  pendingOps: PendingOps;
  pendingRenames: Record<string, string>;
  noteIds: Record<string, string>;
  baseHashes: Record<string, string>;
  snapshot: Snapshot;
};

const MAX_FAILS = 5;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60000;
const STUCK_RETRY_MS = 5 * 60000;
const PULL_CONCURRENCY = 4;
const PUSH_CONCURRENCY = 4;
const BULK_CHUNK = 100;

function isNotePath(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return dot >= 0 && NOTE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

async function parallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export class SyncEngine {
  state: EngineState;
  private expected = new Map<string, string>();
  private failures: Record<string, { count: number; reason: string }> = {};
  private conflicts = new Map<string, Conflict>();
  private phase: SyncPhase = 'idle';
  private done = 0;
  private total = 0;
  private syncing = false;
  private queued = false;
  private retryTimer?: number;
  private retryDelay = RETRY_MIN_MS;
  private stuckTimer?: number;
  private livePushes = new Map<string, Promise<void>>();
  private seenSeq = new Map<string, number>();
  private liveAgain = new Set<string>();
  private synced = new Map<string, string>();
  private wanted = new Set<string>();

  constructor(
    private app: App,
    private settings: () => NeoSettings,
    private exclude: (path: string) => boolean,
    readonly api: SyncApi,
    private bases: BaseStore,
    private backups: BaseStore,
    private events: EngineEvents,
    state: EngineState,
    private isBound: (path: string) => boolean = () => false,
  ) {
    this.state = state;
  }

  baseHashOf(path: string): string | undefined {
    const noteId = this.state.noteIds[path];
    return noteId ? this.state.baseHashes[noteId] : undefined;
  }

  markPending(path: string, op: OpType) {
    this.state.pendingOps[path] = op;
    this.schedule();
  }

  progress(): SyncProgress {
    return {
      phase: this.phase,
      done: this.done,
      total: this.total,
      pending: Object.keys(this.state.pendingOps).length + Object.keys(this.state.pendingRenames).length,
      conflicts: this.conflicts.size,
      stuck: Object.entries(this.failures)
        .filter(([key, f]) => f.count >= MAX_FAILS && this.stillPending(key))
        .map(([key, f]) => ({ path: key.slice(3), reason: f.reason })),
    };
  }

  private stillPending(key: string): boolean {
    const path = key.slice(3);
    return key.startsWith('rn:') ? path in this.state.pendingRenames : path in this.state.pendingOps;
  }

  private setPhase(phase: SyncPhase, done = 0, total = 0) {
    this.phase = phase;
    this.done = done;
    this.total = total;
    this.events.onProgress(this.progress());
  }

  private tick() {
    this.done += 1;
    this.events.onProgress(this.progress());
  }

  private inScope(path: string): boolean {
    if (this.exclude(path)) return false;
    if (!isNotePath(path) && !this.settings().syncAttachments) return false;
    return true;
  }

  noteIdFor(path: string): string {
    let id = this.state.noteIds[path];
    if (!id) {
      id = crypto.randomUUID();
      this.state.noteIds[path] = id;
    }
    return id;
  }

  pathForNote(noteId: string): string | undefined {
    for (const [p, id] of Object.entries(this.state.noteIds)) if (id === noteId) return p;
    return undefined;
  }

  private async localHash(file: TFile): Promise<string> {
    if (isNotePath(file.path)) return sha256(await this.readNote(file));
    return sha256(await this.app.vault.readBinary(file));
  }

  private openEditors(path: string): Editor[] {
    const editors: Editor[] = [];
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view as Partial<MarkdownView>;
      if (view.file?.path === path && view.editor) editors.push(view.editor);
    }
    return editors;
  }

  private async readNote(file: TFile): Promise<string> {
    const editor = this.openEditors(file.path)[0];
    return editor ? editor.getValue() : this.app.vault.read(file);
  }

  applyToEditor(editor: Editor, next: string) {
    const current = editor.getValue();
    if (current === next) return;
    const spans: { from: number; to: number; text: string }[] = [];
    let at = 0;
    for (const [op, text] of new DmpCtor().diff_main(current, next)) {
      const last = spans[spans.length - 1];
      if (op === 0) {
        at += text.length;
      } else if (op === -1) {
        spans.push({ from: at, to: at + text.length, text: '' });
        at += text.length;
      } else if (last && last.to === at) {
        last.text += text;
      } else {
        spans.push({ from: at, to: at, text });
      }
    }
    const changes: EditorChange[] = spans.map(s => s.from === s.to
      ? { from: editor.offsetToPos(s.from), text: s.text }
      : { from: editor.offsetToPos(s.from), to: editor.offsetToPos(s.to), text: s.text });
    editor.transaction({ changes });
  }

  private rememberSnapshot(file: TFile) {
    this.state.snapshot[file.path] = { mtime: file.stat.mtime, size: file.stat.size };
  }

  private async ensureFolders(path: string) {
    const parts = path.split('/');
    parts.pop();
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {
          continue;
        }
      }
    }
  }

  private async writeLocal(path: string, content: string, mine?: string): Promise<string | null> {
    if (this.isBound(path)) return null;
    const hash = await sha256(content);
    this.expected.set(path, hash);
    window.setTimeout(() => {
      if (this.expected.get(path) === hash) this.expected.delete(path);
    }, 15000);
    const rebase = (now: string): string | null => {
      if (mine === undefined || now === mine) return content;
      const merged = merge3(mine, now, content);
      return merged.clean ? merged.text : null;
    };
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (!(existing instanceof TFile)) {
      await this.ensureFolders(path);
      this.rememberSnapshot(await this.app.vault.create(path, content));
      return content;
    }
    const editors = this.openEditors(path);
    if (editors.length) {
      const next = rebase(editors[0].getValue());
      if (next !== null) for (const editor of editors) this.applyToEditor(editor, next);
      return next;
    }
    let written: string | null = null;
    await this.app.vault.process(existing, (data) => {
      written = rebase(data);
      return written ?? data;
    });
    this.rememberSnapshot(existing);
    return written;
  }

  private async takeTheirs(path: string, theirs: string, theirsHash: string, mine: string): Promise<boolean> {
    const written = await this.writeLocal(path, theirs, mine);
    if (written === null) return false;
    await this.setBase(path, theirs, theirsHash);
    if (written === theirs) {
      delete this.state.pendingOps[path];
    } else {
      this.state.pendingOps[path] = 'modify';
      this.schedule();
    }
    return true;
  }

  private async writeLocalBinary(path: string, bytes: ArrayBuffer): Promise<TFile> {
    const hash = await sha256(bytes);
    this.expected.set(path, hash);
    window.setTimeout(() => {
      if (this.expected.get(path) === hash) this.expected.delete(path);
    }, 15000);
    const existing = this.app.vault.getAbstractFileByPath(path);
    let file: TFile;
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, bytes);
      file = existing;
    } else {
      await this.ensureFolders(path);
      file = await this.app.vault.createBinary(path, bytes);
    }
    this.rememberSnapshot(file);
    return file;
  }

  private async backupBinary(f: TFile, label: string) {
    if (!this.settings().conflictBackups) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dot = f.name.lastIndexOf('.');
    const ext = dot >= 0 ? f.name.slice(dot) : '';
    const safe = f.path.replace(/[\\/]/g, '_').replace(/\.[^.]*$/, '');
    await this.backups.writeBinary(`${safe}--${label}--${stamp}${ext}`, await this.app.vault.readBinary(f));
  }

  private async takeServerBlob(path: string): Promise<boolean> {
    const blob = await this.api.getBlob(path);
    if (!blob || (await sha256(blob.bytes)) !== blob.hash) return false;
    const noteId = this.noteIdFor(path);
    const existing = this.app.vault.getAbstractFileByPath(path);
    const localHash = existing instanceof TFile ? await this.localHash(existing) : null;
    const changed = existing instanceof TFile && localHash !== blob.hash && localHash !== this.state.baseHashes[noteId];
    if (changed) await this.backupBinary(existing, 'this-device');
    if (localHash !== blob.hash) await this.writeLocalBinary(path, blob.bytes);
    this.state.baseHashes[noteId] = blob.hash;
    delete this.state.pendingOps[path];
    if (changed) new Notice(`Nimbus: ${path.split('/').pop()} changed on two devices. Nimbus kept the other version and saved a copy of this one.`);
    return true;
  }

  private async trashLocal(file: TFile) {
    this.expected.set(file.path, 'deleted');
    await this.app.fileManager.trashFile(file);
    delete this.state.snapshot[file.path];
    window.setTimeout(() => this.expected.delete(file.path), 15000);
  }

  private async setBase(path: string, content: string | null, hash: string) {
    const noteId = this.noteIdFor(path);
    this.state.baseHashes[noteId] = hash;
    if (content !== null && isNotePath(path)) {
      this.synced.set(path, content);
      await this.bases.write(noteId, content);
    }
  }

  async adoptNoteId(path: string, noteId: string) {
    const old = this.state.noteIds[path];
    if (old === noteId) return;
    this.state.noteIds[path] = noteId;
    if (!old) return;
    if (old in this.state.baseHashes) {
      this.state.baseHashes[noteId] = this.state.baseHashes[old];
      delete this.state.baseHashes[old];
    }
    const base = await this.bases.read(old);
    if (base !== null) {
      await this.bases.write(noteId, base);
      await this.bases.remove(old);
    }
  }

  private async forgetNote(path: string) {
    const noteId = this.state.noteIds[path];
    delete this.state.noteIds[path];
    if (noteId) {
      delete this.state.baseHashes[noteId];
      await this.bases.remove(noteId);
    }
  }

  private async isEcho(file: TFile): Promise<boolean> {
    const expected = this.expected.get(file.path);
    if (!expected) return false;
    const hash = await this.localHash(file);
    if (hash === expected) {
      this.expected.delete(file.path);
      this.rememberSnapshot(file);
      return true;
    }
    return false;
  }

  async onCreate(f: TAbstractFile) {
    if (!(f instanceof TFile) || !this.inScope(f.path)) return;
    if (await this.isEcho(f)) return;
    const cur = this.state.pendingOps[f.path];
    this.state.pendingOps[f.path] = cur === 'delete' ? 'modify' : cur ?? 'create';
    this.schedule();
  }

  async onModify(f: TAbstractFile) {
    if (!(f instanceof TFile) || !this.inScope(f.path)) return;
    if (this.isBound(f.path)) return;
    if (await this.isEcho(f)) return;
    if (isNotePath(f.path)) {
      const noteId = this.noteIdFor(f.path);
      const hash = await sha256(await this.app.vault.read(f));
      if (hash === this.state.baseHashes[noteId]) {
        this.rememberSnapshot(f);
        return;
      }
    }
    if (!this.state.pendingOps[f.path]) this.state.pendingOps[f.path] = 'modify';
    this.schedule();
  }

  async pushLive(path: string, content: string) {
    if (!this.settings().realtimeEnabled || !this.settings().realtimeToken || !this.settings().onboarded) return;
    if (this.exclude(path) || !isNotePath(path) || this.isBound(path)) return;
    if (this.livePushes.has(path)) {
      this.liveAgain.add(path);
      return;
    }
    const run = this.pushLiveOnce(path, content).finally(() => {
      this.livePushes.delete(path);
      if (!this.liveAgain.delete(path)) return;
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) void this.readNote(f).then(text => this.pushLive(path, text));
    });
    this.livePushes.set(path, run);
    await run;
  }

  async settleLive(path: string) {
    await this.livePushes.get(path)?.catch(() => undefined);
  }

  private async pushLiveOnce(path: string, content: string) {
    if (this.isBound(path)) return;
    const open = this.conflicts.get(path);
    if (open) {
      if (open.mine !== content) {
        open.mine = content;
        this.events.onConflictUpdated(open);
      }
      return;
    }
    const noteId = this.noteIdFor(path);
    const baseHash = this.state.baseHashes[noteId] ?? '';
    if (this.state.baseHashes[noteId] === (await sha256(content))) return;
    this.events.onSaveState('saving');
    const res = await this.api.push(path, content, noteId, baseHash);
    if ('ok' in res) {
      await this.setBase(path, content, res.ok.hash);
      delete this.state.pendingOps[path];
      this.saw(path, res.ok.seq);
      this.events.onSeq(res.ok.seq);
      this.events.onSaveState('saved');
    } else if ('conflict' in res) {
      await this.reconcileIncoming(path, res.conflict.content, res.conflict.hash);
    } else {
      this.state.pendingOps[path] = 'modify';
      this.schedule();
    }
    await this.events.persist();
  }

  onDelete(f: TAbstractFile) {
    delete this.state.snapshot[f.path];
    if (f instanceof TFolder ? this.exclude(f.path) : !this.inScope(f.path)) return;
    if (f instanceof TFolder) {
      const prefix = f.path + '/';
      for (const path of Object.keys(this.state.noteIds)) {
        if (path.startsWith(prefix) && this.inScope(path) && this.state.pendingOps[path] !== 'create') this.state.pendingOps[path] = 'delete';
      }
      for (const path of Object.keys(this.state.pendingOps)) {
        if (path.startsWith(prefix) && this.state.pendingOps[path] === 'create') delete this.state.pendingOps[path];
      }
      this.schedule();
      return;
    }
    if (this.expected.get(f.path) === 'deleted') {
      this.expected.delete(f.path);
      return;
    }
    if (this.state.pendingOps[f.path] === 'create') delete this.state.pendingOps[f.path];
    else this.state.pendingOps[f.path] = 'delete';
    this.schedule();
  }

  onRename(f: TAbstractFile, oldPath: string) {
    if (this.expected.has(oldPath) && this.expected.get(oldPath) === `renamed:${f.path}`) {
      this.expected.delete(oldPath);
      return;
    }
    if (this.exclude(f.path) && this.exclude(oldPath)) return;
    if (!(f instanceof TFile)) {
      this.schedule();
      return;
    }
    const nid = this.state.noteIds[oldPath];
    if (nid) {
      this.state.noteIds[f.path] = nid;
      delete this.state.noteIds[oldPath];
    }
    delete this.state.snapshot[oldPath];
    this.rememberSnapshot(f);
    if (this.exclude(oldPath)) {
      this.state.pendingOps[f.path] = 'create';
    } else if (this.exclude(f.path)) {
      this.state.pendingOps[oldPath] = 'delete';
    } else if (this.state.pendingOps[oldPath] === 'create') {
      delete this.state.pendingOps[oldPath];
      this.state.pendingOps[f.path] = 'create';
    } else {
      let origin = oldPath;
      if (this.state.pendingRenames[oldPath]) {
        origin = this.state.pendingRenames[oldPath];
        delete this.state.pendingRenames[oldPath];
      }
      if (origin !== f.path) this.state.pendingRenames[f.path] = origin;
      if (this.state.pendingOps[oldPath] && this.state.pendingOps[oldPath] !== 'delete') {
        delete this.state.pendingOps[oldPath];
        this.state.pendingOps[f.path] = 'modify';
      }
    }
    this.schedule();
  }

  private scheduleTimer?: number;
  schedule(delayMs = 400) {
    void this.events.persist();
    if (!this.settings().realtimeEnabled) return;
    window.clearTimeout(this.scheduleTimer);
    this.scheduleTimer = window.setTimeout(() => void this.syncPending(), delayMs);
  }

  private scheduleRetry() {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => void this.syncPending(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
  }

  private scheduleStuckRetry() {
    if (this.stuckTimer || !this.progress().stuck.length) return;
    this.stuckTimer = window.setTimeout(() => {
      this.stuckTimer = undefined;
      for (const key of Object.keys(this.failures)) if (this.failures[key].count >= MAX_FAILS) this.failures[key].count = MAX_FAILS - 1;
      void this.syncPending();
    }, STUCK_RETRY_MS);
  }

  resetBackoff() {
    this.retryDelay = RETRY_MIN_MS;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  stop() {
    window.clearTimeout(this.scheduleTimer);
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.stuckTimer);
    this.stuckTimer = undefined;
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view as Partial<MarkdownView>;
      const path = view.file?.path;
      if (!path || !view.editor || !this.inScope(path) || this.state.pendingOps[path]) continue;
      const synced = this.synced.get(path);
      if (synced !== undefined && view.editor.getValue() !== synced) this.state.pendingOps[path] = 'modify';
    }
  }

  async detectOfflineChanges() {
    const files = this.app.vault.getFiles().filter(f => this.inScope(f.path));
    const seen = new Set<string>();
    let count = 0;
    for (const f of files) {
      seen.add(f.path);
      const snap = this.state.snapshot[f.path];
      if (snap && snap.mtime === f.stat.mtime && snap.size === f.stat.size) continue;
      const noteId = this.noteIdFor(f.path);
      let hash: string;
      try {
        hash = await this.localHash(f);
      } catch (e) {
        console.error('[Nimbus] could not read', f.path, e);
        continue;
      }
      if (hash !== this.state.baseHashes[noteId]) {
        if (!this.state.pendingOps[f.path]) {
          this.state.pendingOps[f.path] = this.state.baseHashes[noteId] ? 'modify' : 'create';
          count += 1;
        }
      }
      this.rememberSnapshot(f);
    }
    for (const path of Object.keys(this.state.snapshot)) {
      if (seen.has(path) || this.exclude(path)) continue;
      delete this.state.snapshot[path];
      if (this.inScope(path) && this.state.noteIds[path] && !this.state.pendingOps[path]) {
        this.state.pendingOps[path] = 'delete';
        count += 1;
      }
    }
    if (count) console.debug(`[Nimbus] ${count} offline change${count === 1 ? '' : 's'} detected`);
    this.events.onProgress(this.progress());
  }

  async syncPending() {
    if (!this.settings().realtimeEnabled || !this.settings().realtimeToken || !this.settings().onboarded) return;
    if (this.syncing) {
      this.queued = true;
      return;
    }
    this.syncing = true;
    this.events.onSaveState('saving');
    try {
      const renames = Object.entries(this.state.pendingRenames);
      const ops = Object.entries(this.state.pendingOps);
      this.setPhase('pushing', 0, renames.length + ops.length);
      for (const [toPath, fromPath] of renames) {
        if (this.stuck(`rn:${toPath}`)) continue;
        const res = await this.pushRename(fromPath, toPath);
        this.record(`rn:${toPath}`, res.ok, res.reason ?? 'rename failed');
        if (res.ok) delete this.state.pendingRenames[toPath];
        this.tick();
      }
      const deletes = ops.filter(([, op]) => op === 'delete');
      const upserts = ops.filter(([, op]) => op !== 'delete');
      for (const [path] of deletes) {
        if (this.stuck(`op:${path}`)) continue;
        const res = await this.pushDelete(path);
        this.record(`op:${path}`, res.ok, res.reason ?? 'delete failed');
        if (res.ok) delete this.state.pendingOps[path];
        this.tick();
      }
      await parallel(upserts, PUSH_CONCURRENCY, async ([path]) => {
        if (this.stuck(`op:${path}`)) return;
        const result = await this.pushUpsert(path);
        this.record(`op:${path}`, result.ok, result.reason ?? 'push failed');
        if (result.ok) delete this.state.pendingOps[path];
        this.tick();
      });
      this.settings().lastSyncedAt = Date.now();
      await this.events.persist();
      this.events.onSaveState(this.progress().pending === 0 ? 'saved' : 'idle');
    } finally {
      this.syncing = false;
      this.setPhase('idle');
      if (this.queued) {
        this.queued = false;
        this.schedule(50);
      } else if (this.failedThisRun) {
        this.scheduleRetry();
      } else {
        this.retryDelay = RETRY_MIN_MS;
      }
      this.failedThisRun = false;
      this.scheduleStuckRetry();
    }
  }

  private failedThisRun = false;

  private stuck(key: string): boolean {
    return (this.failures[key]?.count ?? 0) >= MAX_FAILS;
  }

  private record(key: string, ok: boolean, reason: string) {
    if (ok) {
      delete this.failures[key];
      return;
    }
    this.failures[key] = { count: (this.failures[key]?.count ?? 0) + 1, reason };
    if (!this.stuck(key)) this.failedThisRun = true;
  }

  private forcePaths = new Set<string>();

  private async pushUpsert(path: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.conflicts.has(path)) return { ok: true };
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return { ok: true };
    if (!this.inScope(path)) return { ok: true };
    const noteId = this.noteIdFor(path);
    const force = this.forcePaths.delete(path);
    if (!isNotePath(path)) return this.pushBlob(f, noteId, force);
    if (this.isBound(path)) return { ok: true };
    await this.settleLive(path);
    const content = await this.readNote(f);
    const baseHash = force ? null : this.state.baseHashes[noteId] ?? '';
    const res = await this.api.push(path, content, noteId, baseHash);
    if ('ok' in res) {
      await this.setBase(path, content, res.ok.hash);
      this.saw(path, res.ok.seq);
      this.events.onSeq(res.ok.seq);
      return { ok: true };
    }
    if ('conflict' in res) {
      await this.reconcileIncoming(path, res.conflict.content, res.conflict.hash);
      return { ok: true };
    }
    return { ok: false, reason: res.error.message };
  }

  private async pushBlob(f: TFile, noteId: string, force = false): Promise<{ ok: boolean; reason?: string }> {
    if (f.stat.size > MAX_BLOB_BYTES) return { ok: false, reason: `larger than ${Math.round(MAX_BLOB_BYTES / 1048576)} MB` };
    const bytes = await this.app.vault.readBinary(f);
    const hash = await sha256(bytes);
    const unchanged = this.state.baseHashes[noteId] === hash;
    if (unchanged && !this.wanted.has(f.path)) return { ok: true };
    const res = await this.api.putBlob(f.path, bytes, noteId, force ? null : this.state.baseHashes[noteId] ?? '');
    if ('error' in res) return { ok: false, reason: res.error };
    if ('tooLarge' in res) return { ok: false, reason: res.tooLarge || 'too large for the server' };
    if ('conflict' in res) return { ok: await this.takeServerBlob(f.path), reason: 'conflict' };
    this.wanted.delete(f.path);
    this.state.baseHashes[noteId] = res.hash;
    return { ok: true };
  }

  private async pushDelete(path: string): Promise<{ ok: boolean; reason?: string }> {
    const noteId = this.state.noteIds[path];
    const res = await this.api.remove(path, noteId);
    if ('error' in res) return { ok: false, reason: res.error };
    await this.forgetNote(path);
    return { ok: true };
  }

  private async pushRename(fromPath: string, toPath: string): Promise<{ ok: boolean; reason?: string }> {
    const noteId = this.state.noteIds[toPath] ?? this.state.noteIds[fromPath];
    const res = await this.api.rename(fromPath, toPath, noteId);
    if ('error' in res) return { ok: false, reason: res.error };
    if (this.state.noteIds[fromPath]) {
      this.state.noteIds[toPath] = this.state.noteIds[fromPath];
      delete this.state.noteIds[fromPath];
    }
    if (!res.renamed && !this.state.pendingOps[toPath]) this.state.pendingOps[toPath] = 'modify';
    if (res.renamed) {
      this.saw(fromPath, res.seq);
      this.saw(toPath, res.seq);
      this.events.onSeq(res.seq);
    }
    return { ok: true };
  }

  private saw(path: string, seq: number) {
    if (seq > (this.seenSeq.get(path) ?? 0)) this.seenSeq.set(path, seq);
  }

  private async reconcileIncoming(path: string, theirs: string, theirsHash: string) {
    const f = this.app.vault.getAbstractFileByPath(path);
    const noteId = this.noteIdFor(path);
    const base = (await this.bases.read(noteId)) ?? '';
    let mine = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      mine = f instanceof TFile ? await this.readNote(f) : '';
      if (mine === theirs) {
        await this.setBase(path, theirs, theirsHash);
        delete this.state.pendingOps[path];
        return;
      }
      const merged = merge3(base, mine, theirs);
      if (!merged.clean) break;
      if ((await this.writeLocal(path, merged.text, mine)) !== null) {
        await this.setBase(path, theirs, theirsHash);
        this.state.pendingOps[path] = 'modify';
        this.schedule();
        return;
      }
    }
    const open = this.conflicts.get(path);
    if (open) {
      open.mine = mine;
      open.theirs = theirs;
      open.theirsHash = theirsHash;
      this.events.onConflictUpdated(open);
      return;
    }
    const conflict: Conflict = { path, noteId, base, mine, theirs, theirsHash };
    this.conflicts.set(path, conflict);
    this.events.onProgress(this.progress());
    this.events.onConflict(conflict);
  }

  private async backup(path: string, label: string, content: string) {
    if (!this.settings().conflictBackups) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = path.replace(/[\\/]/g, '_');
    await this.backups.write(`${safe}--${label}--${stamp}.md`, content);
  }

  async cleanupOldConflictFiles(): Promise<number> {
    let n = 0;
    for (const f of this.app.vault.getFiles()) {
      if (f.name.includes('.sync-conflict-')) {
        try {
          await this.app.fileManager.trashFile(f);
          n += 1;
        } catch {
          continue;
        }
      }
    }
    return n;
  }

  nextConflict(): Conflict | undefined {
    return this.conflicts.values().next().value;
  }

  opsToSave(): PendingOps {
    const ops = { ...this.state.pendingOps };
    for (const path of this.conflicts.keys()) ops[path] ??= 'modify';
    return ops;
  }

  hasConflict(path: string): boolean {
    return this.conflicts.has(path);
  }

  async resolveConflict(path: string, resolved: string, lossless = false) {
    const c = this.conflicts.get(path);
    if (!c) return;
    this.conflicts.delete(path);
    if (!lossless && resolved !== c.mine) await this.backup(path, 'this-device', c.mine);
    await this.writeLocal(path, resolved);
    await this.setBase(path, c.theirs, c.theirsHash);
    this.state.pendingOps[path] = 'modify';
    this.events.onProgress(this.progress());
    this.schedule(50);
  }

  async keepMine(path: string) {
    const c = this.conflicts.get(path);
    if (!c) return;
    this.conflicts.delete(path);
    await this.backup(path, 'other-device', c.theirs);
    await this.setBase(path, c.theirs, c.theirsHash);
    this.state.pendingOps[path] = 'modify';
    this.events.onProgress(this.progress());
    this.schedule(50);
  }

  async keepTheirs(path: string) {
    const c = this.conflicts.get(path);
    if (!c) return;
    this.conflicts.delete(path);
    await this.backup(path, 'this-device', c.mine);
    await this.writeLocal(path, c.theirs);
    await this.setBase(path, c.theirs, c.theirsHash);
    delete this.state.pendingOps[path];
    await this.events.persist();
    this.events.onProgress(this.progress());
  }

  async applyDeltas(changes: Change[]) {
    let maxSeq = this.settings().realtimeSeq ?? 0;
    for (const ch of changes) {
      try {
        await this.applyChange(ch);
        if (ch.op === 'rename') {
          if (ch.fromPath) this.saw(ch.fromPath, ch.seq);
          this.saw(ch.toPath ?? ch.path, ch.seq);
        } else {
          this.saw(ch.path, ch.seq);
        }
      } catch (e) {
        console.error('[Nimbus] apply failed', ch.path, e);
      }
      if (ch.seq > maxSeq) maxSeq = ch.seq;
    }
    await this.events.persist();
    this.events.onProgress(this.progress());
    if (maxSeq > (this.settings().realtimeSeq ?? 0)) this.events.onSeq(maxSeq);
    if (changes.length >= SYNC_PAGE) this.events.onMore(maxSeq);
  }

  private async applyChange(ch: Change) {
    if (ch.op === 'rename') return this.applyRename(ch);
    const path = ch.path;
    if (!this.inScope(path)) return;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (ch.missing) {
      if (existing instanceof TFile && (await this.localHash(existing)) === ch.hash) {
        this.sendAgain(path);
        this.schedule();
      }
      return;
    }
    if (ch.seq <= (this.seenSeq.get(path) ?? 0)) return;
    if (ch.op === 'delete') {
      if (!(existing instanceof TFile)) {
        await this.forgetNote(path);
        return;
      }
      if (this.state.pendingOps[path] && this.state.pendingOps[path] !== 'delete') {
        this.state.pendingOps[path] = 'create';
        await this.forgetNote(path);
        this.noteIdFor(path);
        this.schedule();
        return;
      }
      await this.trashLocal(existing);
      await this.forgetNote(path);
      delete this.state.pendingOps[path];
      return;
    }
    if (ch.kind === 'blob') return this.applyBlob(ch, existing);
    if (ch.noteId) await this.adoptNoteId(path, ch.noteId);
    const noteId = this.noteIdFor(path);
    if (this.isBound(path)) {
      if (ch.hash && existing instanceof TFile) {
        const local = await this.readNote(existing);
        if ((await sha256(local)) === ch.hash) {
          await this.setBase(path, local, ch.hash);
          delete this.state.pendingOps[path];
        }
      }
      return;
    }
    if (existing instanceof TFile) {
      await this.settleLive(path);
      const local = await this.readNote(existing);
      const localHash = await sha256(local);
      if (ch.hash && localHash === ch.hash) {
        await this.setBase(path, local, ch.hash);
        delete this.state.pendingOps[path];
        return;
      }
      if (ch.patch && ch.baseHash === localHash) {
        const patched = applyPatch(local, ch.patch);
        if (patched.ok) {
          const patchedHash = ch.hash ?? (await sha256(patched.text));
          if (await this.takeTheirs(path, patched.text, patchedHash, local)) return;
          return this.reconcileIncoming(path, patched.text, patchedHash);
        }
      }
      const theirs = typeof ch.content === 'string' ? ch.content : (await this.api.content(path))?.content ?? null;
      if (theirs === null) return;
      const theirsHash = ch.hash ?? (await sha256(theirs));
      if (!this.state.pendingOps[path] && localHash === this.state.baseHashes[noteId]) {
        if (await this.takeTheirs(path, theirs, theirsHash, local)) return;
      }
      await this.reconcileIncoming(path, theirs, theirsHash);
      return;
    }
    if (this.state.pendingOps[path] === 'delete') return;
    const theirs = typeof ch.content === 'string' ? ch.content : (await this.api.content(path))?.content ?? null;
    if (theirs === null) return;
    await this.writeLocal(path, theirs);
    await this.setBase(path, theirs, ch.hash ?? (await sha256(theirs)));
    delete this.state.pendingOps[path];
  }

  private sendAgain(path: string) {
    this.wanted.add(path);
    this.state.pendingOps[path] ??= 'modify';
  }

  private async applyBlob(ch: Change, existing: TAbstractFile | null) {
    const noteId = this.noteIdFor(ch.path);
    if (existing instanceof TFile) {
      const localHash = await this.localHash(existing);
      if (ch.hash && localHash === ch.hash) {
        this.state.baseHashes[noteId] = ch.hash;
        this.wanted.delete(ch.path);
        delete this.state.pendingOps[ch.path];
        return;
      }
    } else if (this.state.pendingOps[ch.path] === 'delete') return;
    await this.takeServerBlob(ch.path);
  }

  private async applyRename(ch: Change) {
    const from = ch.fromPath;
    const to = ch.toPath ?? ch.path;
    if (!from || !to || !this.inScope(to)) return;
    let f = this.app.vault.getAbstractFileByPath(from);
    if (!(f instanceof TFile) && ch.noteId) {
      const p = this.pathForNote(ch.noteId);
      if (p) f = this.app.vault.getAbstractFileByPath(p);
    }
    if (f instanceof TFile) {
      const oldPath = f.path;
      this.expected.set(oldPath, `renamed:${to}`);
      await this.ensureFolders(to);
      try {
        await this.app.fileManager.renameFile(f, to);
      } catch {
        this.expected.delete(oldPath);
        return;
      }
      const localId = this.state.noteIds[oldPath];
      delete this.state.noteIds[oldPath];
      if (localId) this.state.noteIds[to] = localId;
      if (ch.noteId) await this.adoptNoteId(to, ch.noteId);
      delete this.state.snapshot[oldPath];
      const moved = this.app.vault.getAbstractFileByPath(to);
      if (moved instanceof TFile) this.rememberSnapshot(moved);
      if (this.state.pendingOps[oldPath]) {
        this.state.pendingOps[to] = this.state.pendingOps[oldPath];
        delete this.state.pendingOps[oldPath];
      }
      return;
    }
    if (ch.kind === 'blob') {
      await this.takeServerBlob(to);
      return;
    }
    const remote = await this.api.content(to);
    if (remote?.content != null) {
      await this.writeLocal(to, remote.content);
      await this.setBase(to, remote.content, remote.hash ?? (await sha256(remote.content)));
    }
  }

  async reconcile() {
    if (!this.settings().realtimeEnabled || !this.settings().realtimeToken || !this.settings().onboarded) return;
    const list = await this.api.list();
    if (!list) {
      this.setPhase('offline');
      return;
    }
    this.setPhase('reconciling', 0, list.length);
    const toPull: ListEntry[] = [];
    const toMerge: ListEntry[] = [];
    const serverPaths = new Set<string>();
    for (const entry of list) {
      this.tick();
      if (!this.inScope(entry.path)) continue;
      const f = this.app.vault.getAbstractFileByPath(entry.path);
      if (entry.deleted) {
        if (f instanceof TFile && !this.state.pendingOps[entry.path]) {
          await this.trashLocal(f);
          await this.forgetNote(entry.path);
        }
        continue;
      }
      serverPaths.add(entry.path);
      if (entry.noteId) await this.adoptNoteId(entry.path, entry.noteId);
      const noteId = this.noteIdFor(entry.path);
      if (!(f instanceof TFile)) {
        if (this.state.pendingOps[entry.path] !== 'delete') toPull.push(entry);
        continue;
      }
      const localHash = await this.localHash(f);
      if (entry.hash && localHash === entry.hash) {
        if (isNotePath(entry.path) && this.state.baseHashes[noteId] !== entry.hash) {
          await this.setBase(entry.path, await this.app.vault.read(f), entry.hash);
        } else {
          this.state.baseHashes[noteId] = entry.hash;
        }
        delete this.state.pendingOps[entry.path];
        if (entry.missing) this.sendAgain(entry.path);
        this.rememberSnapshot(f);
        continue;
      }
      if (this.state.pendingOps[entry.path] || this.isBound(entry.path)) continue;
      if (localHash === this.state.baseHashes[noteId]) toPull.push(entry);
      else toMerge.push(entry);
    }
    for (const f of this.app.vault.getFiles()) {
      if (!this.inScope(f.path) || serverPaths.has(f.path) || this.state.pendingOps[f.path]) continue;
      this.state.pendingOps[f.path] = 'create';
    }
    await this.pull(toPull);
    for (const entry of toMerge) {
      if (this.isBound(entry.path)) continue;
      if (!isNotePath(entry.path)) {
        await this.takeServerBlob(entry.path);
        continue;
      }
      const remote = await this.api.content(entry.path);
      if (remote?.content != null) await this.reconcileIncoming(entry.path, remote.content, remote.hash ?? entry.hash ?? '');
    }
    await this.events.persist();
    this.setPhase('idle');
  }

  private async pull(entries: ListEntry[]) {
    if (!entries.length) return;
    this.setPhase('pulling', 0, entries.length);
    const notes = entries.filter(e => e.kind !== 'blob' && isNotePath(e.path));
    const blobs = entries.filter(e => !(e.kind !== 'blob' && isNotePath(e.path)));
    const chunks: string[][] = [];
    for (let i = 0; i < notes.length; i += BULK_CHUNK) chunks.push(notes.slice(i, i + BULK_CHUNK).map(e => e.path));
    await parallel(chunks, PULL_CONCURRENCY, async (paths) => {
      const fetched = await this.api.bulk(paths);
      if (!fetched) {
        this.done += paths.length;
        return;
      }
      for (const entry of fetched) {
        if (entry.content !== null && !this.isBound(entry.path)) {
          await this.writeLocal(entry.path, entry.content);
          await this.setBase(entry.path, entry.content, entry.hash ?? (await sha256(entry.content)));
          delete this.state.pendingOps[entry.path];
        }
        this.tick();
      }
    });
    await parallel(blobs, PULL_CONCURRENCY, async (entry) => {
      await this.takeServerBlob(entry.path);
      this.tick();
    });
  }

  async pushAll(force = false) {
    for (const f of this.app.vault.getFiles()) {
      if (!this.inScope(f.path)) continue;
      if (!this.state.pendingOps[f.path]) this.state.pendingOps[f.path] = 'modify';
      if (force) this.forcePaths.add(f.path);
    }
    await this.syncPending();
  }

  async preflight(): Promise<{ local: number; server: number; overlap: number; differing: number } | null> {
    const list = await this.api.list();
    if (!list) return null;
    const server = list.filter((e) => !e.deleted && this.inScope(e.path));
    const localFiles = this.app.vault.getFiles().filter((f) => this.inScope(f.path));
    const byPath = new Map(server.map((e) => [e.path, e]));
    let overlap = 0;
    let differing = 0;
    for (const f of localFiles) {
      const e = byPath.get(f.path);
      if (!e) continue;
      overlap += 1;
      if (e.hash && (await this.localHash(f)) !== e.hash) differing += 1;
    }
    return { local: localFiles.length, server: server.length, overlap, differing };
  }

  async pullAll() {
    const list = await this.api.list();
    if (!list) {
      new Notice('Nimbus: could not connect. Try again in a moment.');
      return;
    }
    const entries = list.filter(e => !e.deleted && this.inScope(e.path));
    for (const entry of entries) delete this.state.pendingOps[entry.path];
    await this.pull(entries);
    await this.events.persist();
    this.setPhase('idle');
    new Notice(`Nimbus: downloaded ${entries.length} file${entries.length === 1 ? '' : 's'}.`);
  }

  async fixSyncErrors(): Promise<{ fixed: boolean; reason?: string }> {
    while (this.syncing) await new Promise((r) => window.setTimeout(r, 200));
    this.failures = {};
    this.resetBackoff();
    await this.reconcile();
    await this.syncPending();
    const failed = Object.entries(this.failures).filter(([key]) => this.stillPending(key));
    for (const [, f] of failed) f.count = MAX_FAILS;
    window.clearTimeout(this.retryTimer);
    this.events.onProgress(this.progress());
    if (!failed.length) return { fixed: true };
    const reason = failed[0][1].reason;
    new Notice(`Nimbus: ${failed.length} file${failed.length === 1 ? '' : 's'} could not sync. ${reason}`, 10000);
    return { fixed: false, reason };
  }

  async onHello(currentSeq: number) {
    this.resetBackoff();
    if (!this.settings().onboarded) return;
    const last = this.settings().realtimeSeq ?? 0;
    if (last <= 0) {
      await this.reconcile();
      this.events.onSeq(currentSeq);
    }
    await this.syncPending();
  }

  needsSync(currentSeq: number): boolean {
    const last = this.settings().realtimeSeq ?? 0;
    return last > 0 && currentSeq > last;
  }
}
