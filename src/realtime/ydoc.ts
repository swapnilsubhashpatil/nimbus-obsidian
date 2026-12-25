import * as Y from 'yjs';
import { fromBase64, toBase64 } from 'lib0/buffer';
import type { AnyClientMessage, DocErrorMessage, DocSyncMessage, YServerMessage } from '@shared/protocol';
import { YDOC_MAX_CHARS, YTEXT_NAME, YUPDATE_MAX_B64 } from '@shared/protocol';
import type { OpType } from '../types';
import { sha256 } from '../sync/merge';

export const REMOTE = 'nimbus-remote';
export const CLOSE_AFTER_MS = 10000;
export const OPEN_TIMEOUT_MS = 10000;
const MAX_TRIES = 3;
const MAX_PENDING_CLOSE = 20;
const MAX_PATH = 1024;
const MAX_RESYNCS = 5;
const RESYNC_WINDOW_MS = 60000;

export type YEngine = {
  settleLive(path: string): Promise<void>;
  pushLive(path: string, content: string): Promise<void>;
  baseHashOf(path: string): string | undefined;
  adoptNoteId(path: string, noteId: string): Promise<void>;
  markPending(path: string, op: OpType): void;
  hasConflict(path: string): boolean;
};

export type YHost<V> = {
  engine: YEngine;
  send(msg: AnyClientMessage): void;
  ready(): boolean;
  inScope(path: string): boolean;
  viewPath(view: V): string | null;
  viewText(view: V): string;
  setText(view: V, text: string): void;
  attach(view: V, text: Y.Text, undo: Y.UndoManager): unknown;
  detach(view: V): void;
  changed?(): void;
};

export type LocalDoc<V> = {
  noteId: string | null;
  path: string;
  epoch: string | null;
  doc: Y.Doc;
  text: Y.Text;
  undo: Y.UndoManager;
  synced: boolean;
  everSynced: boolean;
  views: Set<V>;
  origins: Map<unknown, V>;
  closing: boolean;
  dead: boolean;
  openTimer: ReturnType<typeof setTimeout> | null;
  resyncs: number[];
};

export class YManager<V> {
  private enabled = false;
  private docs = new Map<string, LocalDoc<V>>();
  private byNote = new Map<string, LocalDoc<V>>();
  private views = new Map<V, string>();
  private aliases = new Map<string, LocalDoc<V>>();
  private requested = new Map<string, LocalDoc<V>>();
  private v1Only = new Set<string>();
  private opening = new Set<string>();
  private flushing = new Set<string>();
  private binding = new Set<V>();
  private tries = new Map<string, number>();
  private closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingClose = new Set<LocalDoc<V>>();
  private work: Promise<unknown> = Promise.resolve();

  constructor(private host: YHost<V>, private openTimeoutMs = OPEN_TIMEOUT_MS) {}

  isBound(path: string): boolean {
    return this.docs.has(this.livePath(path) ?? path);
  }

  isLive(): boolean {
    return this.enabled;
  }

  async textHash(path: string): Promise<string | null> {
    const ld = this.docs.get(this.livePath(path) ?? path);
    return ld ? sha256(ld.text.toString()) : null;
  }

  settled(): Promise<unknown> {
    return this.work;
  }

  onHello(yjs: boolean) {
    this.enabled = yjs;
    if (!yjs) {
      this.releaseAll();
      this.host.changed?.();
      return;
    }
    for (const ld of this.docs.values()) {
      ld.synced = false;
      this.sendOpen(ld);
    }
    this.refresh();
    this.host.changed?.();
  }

  onDisconnect() {
    for (const ld of this.docs.values()) {
      ld.synced = false;
      this.clearOpenTimer(ld);
    }
    this.requested.clear();
  }

  stop() {
    for (const ld of [...this.docs.values()]) this.destroy(ld);
    for (const t of this.closeTimers.values()) clearTimeout(t);
    this.closeTimers.clear();
    this.views.clear();
    this.aliases.clear();
  }

  refresh() {
    for (const view of [...this.views.keys()]) this.viewChanged(view, this.host.viewPath(view));
  }

  renamed(from: string, to: string) {
    this.aliases.delete(from);
    const ld = this.docs.get(from);
    if (ld && !ld.dead && from !== to) {
      const other = this.docs.get(to);
      if (other && other !== ld) this.release(other, 'modify');
      this.docs.delete(from);
      this.cancelClose(from);
      ld.path = to;
      this.docs.set(to, ld);
      if (!this.canOpen(to)) this.release(ld, 'modify');
    }
    for (const [view, p] of this.views) if (p === from) this.views.set(view, to);
    this.refresh();
  }

  private livePath(path: string | null): string | null {
    if (!path) return path;
    const ld = this.aliases.get(path);
    if (!ld) return path;
    if (!ld.dead && this.docs.get(ld.path) === ld) return ld.path;
    this.aliases.delete(path);
    return path;
  }

  private pathOf(view: V): string | null {
    return this.livePath(this.host.viewPath(view));
  }

  private pruneAliases() {
    for (const [old, ld] of this.aliases) {
      if (ld.dead || ![...this.views.keys()].some((v) => this.host.viewPath(v) === old)) this.aliases.delete(old);
    }
  }

  viewChanged(view: V, raw: string | null) {
    const path = this.livePath(raw);
    const loose: LocalDoc<V>[] = [];
    for (const ld of this.docs.values()) {
      if (ld.views.has(view) && ld.path !== path) {
        this.unbindView(ld, view);
        loose.push(ld);
      }
    }
    const prev = this.views.get(view);
    if (path) this.views.set(view, path);
    else this.views.delete(view);
    this.pruneAliases();
    for (const ld of loose) this.rebind(ld);
    if (prev && prev !== path) this.closeIfHidden(prev);
    if (!path) return;
    this.cancelClose(path);
    const ld = this.docs.get(path);
    if (!ld) {
      void this.open(path);
      return;
    }
    if (ld.closing) {
      ld.closing = false;
      this.pendingClose.delete(ld);
    }
    if (ld.synced) this.bindLater(view, ld);
  }

  viewGone(view: V) {
    const loose: LocalDoc<V>[] = [];
    for (const ld of this.docs.values()) {
      if (!ld.views.delete(view)) continue;
      for (const [origin, v] of ld.origins) if (v === view) ld.origins.delete(origin);
      loose.push(ld);
    }
    const prev = this.views.get(view);
    this.views.delete(view);
    this.pruneAliases();
    for (const ld of loose) this.rebind(ld);
    if (prev) this.closeIfHidden(prev);
  }

  onMessage(msg: YServerMessage) {
    if (msg.type === 'doc-sync') this.onSync(msg);
    else if (msg.type === 'doc-update') this.onUpdate(msg.noteId, msg.update);
    else if (msg.type === 'doc-closed') this.onClosed(msg.noteId, msg.reason);
    else if (msg.type === 'doc-renamed') this.onRenamed(msg.noteId, msg.path);
    else if (msg.type === 'doc-error') this.onError(msg);
  }

  private canOpen(path: string): boolean {
    return this.enabled
      && this.host.ready()
      && path.length <= MAX_PATH
      && path.toLowerCase().endsWith('.md')
      && this.host.inScope(path)
      && !this.v1Only.has(path)
      && !this.host.engine.hasConflict(path);
  }

  private editorText(path: string): string | null {
    for (const view of this.views.keys()) if (this.pathOf(view) === path) return this.host.viewText(view);
    return null;
  }

  async open(path: string) {
    if (!this.canOpen(path) || this.docs.has(path) || this.opening.has(path)) return;
    const first = this.editorText(path);
    if (first === null || first.length > YDOC_MAX_CHARS) return;
    this.opening.add(path);
    try {
      await this.host.engine.settleLive(path);
      const text = this.editorText(path);
      if (text === null || text.length > YDOC_MAX_CHARS) return;
      if ((await sha256(text)) !== this.host.engine.baseHashOf(path)) await this.host.engine.pushLive(path, text);
      if (!this.canOpen(path) || this.docs.has(path) || this.editorText(path) === null) return;
      this.sendOpen(this.create(path));
    } finally {
      this.opening.delete(path);
    }
  }

  private create(path: string): LocalDoc<V> {
    const doc = new Y.Doc();
    const text = doc.getText(YTEXT_NAME);
    const undo = new Y.UndoManager(text, { trackedOrigins: new Set(), captureTimeout: 500 });
    const ld: LocalDoc<V> = {
      noteId: null, path, epoch: null, doc, text, undo,
      synced: false, everSynced: false, views: new Set(), origins: new Map(), closing: false, dead: false,
      openTimer: null, resyncs: [],
    };
    doc.on('update', (update: Uint8Array, origin: unknown) => this.onLocal(ld, update, origin));
    this.docs.set(path, ld);
    return ld;
  }

  private sendOpen(ld: LocalDoc<V>) {
    if (!this.host.ready()) return;
    this.requested.set(ld.path, ld);
    this.clearOpenTimer(ld);
    ld.openTimer = setTimeout(() => {
      ld.openTimer = null;
      if (ld.dead || ld.synced || this.docs.get(ld.path) !== ld || !this.host.ready()) return;
      void this.fallbackFlush(ld);
    }, this.openTimeoutMs);
    this.host.send({
      type: 'doc-open',
      path: ld.path,
      sv: toBase64(Y.encodeStateVector(ld.doc)),
      ...(ld.noteId ? { noteId: ld.noteId } : {}),
      ...(ld.epoch ? { epoch: ld.epoch } : {}),
    });
  }

  private clearOpenTimer(ld: LocalDoc<V>) {
    if (ld.openTimer) clearTimeout(ld.openTimer);
    ld.openTimer = null;
  }

  private onLocal(ld: LocalDoc<V>, update: Uint8Array, origin: unknown) {
    if (origin === REMOTE || ld.dead) return;
    const view = ld.origins.get(origin);
    if (view !== undefined && this.pathOf(view) !== ld.path) {
      ld.dead = true;
      setTimeout(() => this.reset(ld), 0);
      return;
    }
    if (!ld.synced || !ld.noteId || !this.host.ready()) return;
    const b64 = toBase64(update);
    if (b64.length > YUPDATE_MAX_B64) {
      ld.dead = true;
      setTimeout(() => void this.fallbackFlush(ld), 0);
      return;
    }
    this.host.send({ type: 'doc-update', noteId: ld.noteId, update: b64 });
  }

  private reset(ld: LocalDoc<V>) {
    const path = ld.path;
    this.destroy(ld);
    this.host.engine.markPending(path, 'modify');
    this.refresh();
  }

  private onSync(msg: DocSyncMessage) {
    const asked = this.requested.get(msg.path);
    const ld = this.docs.get(msg.path) ?? asked ?? this.byNote.get(msg.noteId);
    if (asked === ld) this.requested.delete(msg.path);
    if (!ld || ld.dead) {
      if (this.host.ready() && !this.opening.has(msg.path) && !this.flushing.has(msg.path)) this.host.send({ type: 'doc-close', noteId: msg.noteId });
      return;
    }
    this.clearOpenTimer(ld);
    if (ld.epoch && ld.epoch !== msg.epoch) {
      void this.fallbackFlush(ld);
      return;
    }
    let mine: Uint8Array;
    try {
      Y.applyUpdate(ld.doc, fromBase64(msg.update), REMOTE);
      mine = Y.encodeStateAsUpdate(ld.doc, fromBase64(msg.sv));
    } catch {
      void this.fallbackFlush(ld);
      return;
    }
    if (ld.text.toString().includes('\r')) {
      this.v1Only.add(ld.path);
      if (this.host.ready()) this.host.send({ type: 'doc-close', noteId: msg.noteId });
      this.release(ld, 'modify');
      return;
    }
    ld.epoch = msg.epoch;
    if (ld.noteId && ld.noteId !== msg.noteId && this.byNote.get(ld.noteId) === ld) this.byNote.delete(ld.noteId);
    ld.noteId = msg.noteId;
    this.byNote.set(msg.noteId, ld);
    void this.host.engine.adoptNoteId(ld.path, msg.noteId);
    if (mine.length > 2) {
      const update = toBase64(mine);
      if (update.length > YUPDATE_MAX_B64) {
        void this.fallbackFlush(ld);
        return;
      }
      this.host.send({ type: 'doc-update', noteId: msg.noteId, update });
    }
    ld.synced = true;
    ld.everSynced = true;
    if (ld.closing) {
      this.close(ld.path);
      return;
    }
    this.rebind(ld);
  }

  private onUpdate(noteId: string, update: string) {
    const ld = this.byNote.get(noteId);
    if (!ld || ld.dead) return;
    try {
      Y.applyUpdate(ld.doc, fromBase64(update), REMOTE);
    } catch {
      void this.fallbackFlush(ld);
      return;
    }
    if (!ld.views.size) return;
    const text = ld.text.toString();
    for (const view of ld.views) {
      if (this.host.viewText(view) === text) continue;
      if (text.includes('\r')) this.v1Only.add(ld.path);
      void this.fallbackFlush(ld);
      return;
    }
  }

  private onClosed(noteId: string, reason: string) {
    const ld = this.byNote.get(noteId);
    if (reason === 'off') {
      this.enabled = false;
      this.releaseAll();
      this.host.changed?.();
      return;
    }
    if (!ld) return;
    if (reason === 'too-large') this.v1Only.add(ld.path);
    this.release(ld, reason === 'deleted' ? 'create' : 'modify');
  }

  private onRenamed(noteId: string, path: string) {
    const ld = this.byNote.get(noteId);
    if (!ld || ld.path === path) return;
    const old = ld.path;
    const other = this.docs.get(path);
    if (other && other !== ld) this.release(other, 'modify');
    if (this.docs.get(old) === ld) this.docs.delete(old);
    this.cancelClose(old);
    ld.path = path;
    this.docs.set(path, ld);
    for (const view of this.views.keys()) if (this.host.viewPath(view) === old) this.aliases.set(old, ld);
    for (const [view, p] of this.views) if (p === old) this.views.set(view, path);
    this.closeIfHidden(path);
  }

  private onError(msg: DocErrorMessage) {
    const asked = msg.path ? this.requested.get(msg.path) : undefined;
    const ld = (msg.noteId ? this.byNote.get(msg.noteId) : undefined) ?? (msg.path ? this.docs.get(msg.path) ?? asked : undefined);
    if (msg.path && asked === ld) this.requested.delete(msg.path);
    if (msg.reason === 'off') {
      this.enabled = false;
      this.releaseAll();
      this.host.changed?.();
      return;
    }
    if (msg.reason === 'not-open') {
      if (!ld || ld.dead) return;
      if (ld.synced) {
        const now = Date.now();
        ld.resyncs = ld.resyncs.filter((t) => now - t < RESYNC_WINDOW_MS);
        ld.resyncs.push(now);
        if (ld.resyncs.length > MAX_RESYNCS) {
          void this.fallbackFlush(ld);
          return;
        }
        ld.synced = false;
        this.sendOpen(ld);
      } else if (msg.path && !msg.noteId) {
        this.clearOpenTimer(ld);
        void this.fallbackFlush(ld);
      }
      return;
    }
    if (msg.reason === 'invalid') {
      if (ld && !ld.dead) void this.fallbackFlush(ld);
      return;
    }
    const path = ld?.path ?? msg.path;
    if (path) this.v1Only.add(path);
    if (ld) this.release(ld, 'modify');
  }

  private close(path: string) {
    const ld = this.docs.get(path);
    if (!ld || this.shown(path)) return;
    if (!this.host.ready() || !ld.synced || !ld.noteId) {
      ld.closing = true;
      this.pendingClose.add(ld);
      if (this.pendingClose.size > MAX_PENDING_CLOSE) {
        const oldest = this.pendingClose.values().next().value as LocalDoc<V>;
        this.release(oldest, 'modify');
      }
      return;
    }
    this.host.send({ type: 'doc-close', noteId: ld.noteId });
    this.release(ld, 'modify');
  }

  private shown(path: string): boolean {
    for (const p of this.views.values()) if (p === path) return true;
    return false;
  }

  private closeIfHidden(path: string) {
    if (!this.docs.has(path) || this.shown(path)) return;
    this.cancelClose(path);
    this.closeTimers.set(path, setTimeout(() => {
      this.closeTimers.delete(path);
      this.close(path);
    }, CLOSE_AFTER_MS));
  }

  private cancelClose(path: string) {
    const t = this.closeTimers.get(path);
    if (t) clearTimeout(t);
    this.closeTimers.delete(path);
  }

  private rebind(ld: LocalDoc<V>) {
    if (ld.dead || !ld.synced || ld.views.size) return;
    for (const [view, path] of this.views) {
      if (path === ld.path) {
        this.bindLater(view, ld);
        return;
      }
    }
  }

  private bindLater(view: V, ld: LocalDoc<V>) {
    setTimeout(() => void this.bind(view, ld), 0);
  }

  private bindable(view: V, ld: LocalDoc<V>): boolean {
    return !ld.dead && ld.synced && ld.views.size === 0 && this.docs.get(ld.path) === ld && this.pathOf(view) === ld.path;
  }

  private async bind(view: V, ld: LocalDoc<V>) {
    if (!this.bindable(view, ld) || this.binding.has(view)) return;
    this.binding.add(view);
    try {
      const before = this.host.viewText(view);
      if (before !== ld.text.toString()) {
        const clean = (await sha256(before)) === this.host.engine.baseHashOf(ld.path);
        if (!this.bindable(view, ld)) return;
        if (this.host.viewText(view) !== before) {
          this.bindLater(view, ld);
          return;
        }
        if (!clean) {
          void this.fallbackFlush(ld);
          return;
        }
        this.host.setText(view, ld.text.toString());
        if (this.host.viewText(view) !== ld.text.toString()) {
          void this.fallbackFlush(ld);
          return;
        }
      }
      const origin = this.host.attach(view, ld.text, ld.undo);
      ld.views.add(view);
      ld.origins.set(origin, view);
      this.tries.delete(ld.path);
      this.host.changed?.();
    } finally {
      this.binding.delete(view);
    }
  }

  private unbindView(ld: LocalDoc<V>, view: V) {
    ld.views.delete(view);
    for (const [origin, v] of ld.origins) if (v === view) ld.origins.delete(origin);
    this.host.detach(view);
  }

  private async fallbackFlush(ld: LocalDoc<V>) {
    const path = ld.path;
    const n = (this.tries.get(path) ?? 0) + 1;
    this.tries.set(path, n);
    const text = ld.text.toString();
    if (this.docs.get(path) === ld) this.destroy(ld);
    else ld.dead = true;
    if (n > MAX_TRIES) this.v1Only.add(path);
    this.flushing.add(path);
    try {
      const editor = this.editorText(path);
      if (editor !== null) await this.host.engine.pushLive(path, editor);
      else if ((await sha256(text)) !== this.host.engine.baseHashOf(path)) this.host.engine.markPending(path, 'modify');
    } finally {
      this.flushing.delete(path);
    }
    if (n <= MAX_TRIES) await this.open(path);
  }

  private releaseAll() {
    for (const ld of [...this.docs.values()]) this.release(ld, 'modify');
  }

  private release(ld: LocalDoc<V>, op: OpType) {
    const path = ld.path;
    const text = ld.views.size ? ld.text.toString() : this.editorText(path) ?? (ld.everSynced ? ld.text.toString() : null);
    this.destroy(ld);
    if (text === null) {
      this.host.engine.markPending(path, op);
      return;
    }
    const job = sha256(text).then((hash) => {
      if (hash !== this.host.engine.baseHashOf(path)) this.host.engine.markPending(path, op);
    });
    this.work = this.work.then(() => job).catch(() => undefined);
  }

  private destroy(ld: LocalDoc<V>) {
    ld.dead = true;
    this.clearOpenTimer(ld);
    for (const view of ld.views) this.host.detach(view);
    ld.views.clear();
    ld.origins.clear();
    if (this.docs.get(ld.path) === ld) this.docs.delete(ld.path);
    if (ld.noteId && this.byNote.get(ld.noteId) === ld) this.byNote.delete(ld.noteId);
    for (const [p, v] of this.requested) if (v === ld) this.requested.delete(p);
    for (const [p, v] of this.aliases) if (v === ld) this.aliases.delete(p);
    this.pendingClose.delete(ld);
    this.cancelClose(ld.path);
    ld.undo.destroy();
    ld.doc.destroy();
    this.host.changed?.();
  }
}
