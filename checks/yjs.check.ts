import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as Y from 'yjs';
import { fromBase64, toBase64 } from 'lib0/buffer';

const fakeUrl = pathToFileURL(join(__dirname, 'fakeObsidian.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'obsidian' ? { url: fakeUrl, shortCircuit: true } : next(specifier, context);
  },
});
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;

const { TFile } = require('./fakeObsidian') as typeof import('./fakeObsidian');
const { SyncEngine } = require('../src/sync/engine') as typeof import('../src/sync/engine');
const { sha256 } = require('../src/sync/merge') as typeof import('../src/sync/merge');
const { YManager } = require('../src/realtime/ydoc') as typeof import('../src/realtime/ydoc');

type AnyClientMessage = import('@shared/protocol').AnyClientMessage;
type YServerMessage = import('@shared/protocol').YServerMessage;
type OpType = import('../src/types').OpType;

const PATH = 'Plan.md';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const SEED = '# Plan\n\nalpha bravo charlie delta echo\n\nfoxtrot golf hotel india juliet\n';

function diffInto(text: Y.Text, from: string, to: string, origin: unknown) {
  let pre = 0;
  while (pre < from.length && pre < to.length && from[pre] === to[pre]) pre += 1;
  let suf = 0;
  while (suf < from.length - pre && suf < to.length - pre && from[from.length - 1 - suf] === to[to.length - 1 - suf]) suf += 1;
  text.doc!.transact(() => {
    if (from.length - pre - suf > 0) text.delete(pre, from.length - pre - suf);
    if (to.length - pre - suf > 0) text.insert(pre, to.slice(pre, to.length - suf));
  }, origin);
}

function boundaries(text: string): number[] {
  const out = [0];
  for (let i = 1; i <= text.length; i += 1) if (text[i - 1] === ' ' || text[i - 1] === '\n') out.push(i);
  return out;
}

function insertToken(text: string, token: string): string {
  const spots = boundaries(text);
  const at = spots[Math.floor(Math.random() * spots.length)];
  return text.slice(0, at) + token + ' ' + text.slice(at);
}

class FakeView {
  conf: object | null = null;
  undo: Y.UndoManager | null = null;
  ytext: Y.Text | null = null;
  observer: ((e: Y.YTextEvent, tr: Y.Transaction) => void) | null = null;
  constructor(public path: string | null, public text: string) {}
  type(next: string) {
    const prev = this.text;
    this.text = next;
    if (this.conf && this.ytext) diffInto(this.ytext, prev, next, this.conf);
  }
}

class Server {
  doc = new Y.Doc();
  text = this.doc.getText('content');
  epoch = 'epoch-1';
  noteId = 'note-1';
  clients = new Set<Client>();
  opens = 0;
  updatesFrom = new Map<Client, number>();
  path = PATH;
  silent = false;

  constructor(seed: string) {
    this.text.insert(0, seed);
    this.watch();
  }

  watch() {
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      for (const c of this.clients) {
        if (c !== origin && c.opened.has(this.noteId)) c.deliver({ type: 'doc-update', noteId: this.noteId, update: toBase64(u) });
      }
    });
  }

  reseed(text: string) {
    this.doc.destroy();
    this.doc = new Y.Doc();
    this.text = this.doc.getText('content');
    this.text.insert(0, text);
    this.epoch = 'epoch-2';
    this.watch();
  }

  async handle(c: Client, msg: AnyClientMessage) {
    if (msg.type === 'doc-open') {
      if (this.silent) return;
      if (msg.path !== this.path) return c.deliver({ type: 'doc-error', reason: 'missing', path: msg.path });
      this.opens += 1;
      c.opened.add(this.noteId);
      const sv = msg.epoch && msg.epoch !== this.epoch ? new Uint8Array([0]) : fromBase64(msg.sv);
      c.deliver({
        type: 'doc-sync',
        path: msg.path,
        noteId: this.noteId,
        epoch: this.epoch,
        update: toBase64(Y.encodeStateAsUpdate(this.doc, sv)),
        sv: toBase64(Y.encodeStateVector(this.doc)),
        hash: await sha256(this.text.toString()),
      });
    } else if (msg.type === 'doc-update') {
      if (!c.opened.has(msg.noteId)) return c.deliver({ type: 'doc-error', reason: 'not-open', noteId: msg.noteId });
      this.updatesFrom.set(c, (this.updatesFrom.get(c) ?? 0) + 1);
      Y.applyUpdate(this.doc, fromBase64(msg.update), c);
    } else if (msg.type === 'doc-close') {
      c.opened.delete(msg.noteId);
    }
  }
}

class Client {
  online = true;
  opened = new Set<string>();
  sent: AnyClientMessage[] = [];
  base: string | undefined;
  pushes: string[] = [];
  pending: [string, OpType][] = [];
  pushedPaths: string[] = [];
  view: FakeView;
  ymgr: InstanceType<typeof YManager<FakeView>>;
  private inbox: Promise<void> = Promise.resolve();

  constructor(private server: Server, text: string, private latency = 1, openTimeout = 10000) {
    server.clients.add(this);
    this.view = new FakeView(PATH, text);
    const engine = {
      settleLive: async () => undefined,
      pushLive: async (path: string, content: string) => {
        this.pushedPaths.push(path);
        if (path !== this.server.path) return;
        this.pushes.push(content);
        diffInto(this.server.text, this.server.text.toString(), content, 'v1');
        this.base = await sha256(content);
      },
      baseHashOf: (path: string) => (path === this.server.path ? this.base : undefined),
      adoptNoteId: async () => undefined,
      markPending: (path: string, op: OpType) => void this.pending.push([path, op]),
      hasConflict: () => false,
    };
    this.ymgr = new YManager<FakeView>({
      engine,
      send: (msg) => {
        if (!this.online) return;
        this.sent.push(msg);
        void sleep(this.latency).then(() => this.server.handle(this, msg));
      },
      ready: () => this.online,
      inScope: () => true,
      viewPath: (v) => v.path,
      viewText: (v) => v.text,
      setText: (v, t) => { v.text = t; },
      attach: (v, ytext, undo) => {
        const conf = {};
        v.conf = conf;
        v.ytext = ytext;
        v.undo = undo;
        v.observer = (_e, tr) => { if (tr.origin !== conf) v.text = ytext.toString().replace(/\r\n?/g, '\n'); };
        ytext.observe(v.observer);
        undo.addTrackedOrigin(conf);
        return conf;
      },
      detach: (v) => {
        if (v.ytext && v.observer) v.ytext.unobserve(v.observer);
        v.conf = null;
        v.ytext = null;
        v.observer = null;
      },
    }, openTimeout);
  }

  deliver(msg: YServerMessage) {
    if (!this.online) return;
    this.inbox = this.inbox.then(() => sleep(1)).then(() => {
      if (this.online) this.ymgr.onMessage(msg);
    });
  }

  offline() {
    this.online = false;
    this.opened.clear();
    this.ymgr.onDisconnect();
  }

  hello(yjs = true) {
    this.online = true;
    this.ymgr.onHello(yjs);
  }

  bound() {
    return this.view.conf !== null;
  }
}

async function until(what: string, ok: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function countOnce(text: string, tokens: string[], label: string) {
  for (const t of tokens) assert.equal(text.split(`${t} `).length - 1, 1, `${label}: "${t}" present exactly once`);
}

async function offlineConvergence() {
  const server = new Server(SEED);
  const a = new Client(server, SEED);
  a.base = await sha256(SEED);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('first bind', () => a.bound());
  assert.equal(a.pushes.length, 0, 'a clean note opens without a v1 push');

  a.offline();
  const sentBefore = a.sent.length;
  const tokens: string[] = [];
  for (let i = 0; i < 500; i += 1) {
    const t = `ka${i}`;
    tokens.push(t);
    a.view.type(insertToken(a.view.text, t));
  }
  for (let i = 0; i < 200; i += 1) {
    const t = `kb${i}`;
    tokens.push(t);
    const now = server.text.toString();
    diffInto(server.text, now, insertToken(now, t), 'other-client');
  }
  assert.equal(a.sent.length, sentBefore, 'nothing is sent while offline');

  a.hello();
  await until('convergence', () => a.view.text === server.text.toString() && a.view.text.includes('kb199 ') && server.text.toString().includes('ka499 '));
  countOnce(server.text.toString(), tokens, 'server');
  countOnce(a.view.text, tokens, 'device');
  assert.equal(server.text.toString().replace(/k[ab]\d+ /g, ''), SEED, 'seed text intact');

  a.view.type(a.view.text + 'online tail ');
  await until('live update', () => server.text.toString().endsWith('online tail '));
  diffInto(server.text, server.text.toString(), 'from mcp ' + server.text.toString(), 'mcp');
  await until('remote update reaches the editor', () => a.view.text.startsWith('from mcp '));
  const before = a.view.text;
  a.view.undo!.undo();
  assert.ok(a.view.text.startsWith('from mcp '), 'undo keeps the AI write');
  assert.ok(a.view.text.includes('kb0 '), 'undo keeps the other device');
  assert.ok(!a.view.text.includes('online tail'), 'undo removes own typing');
  a.view.undo!.redo();
  assert.equal(a.view.text, before, 'redo restores own typing');
  await until('redo reaches the server', () => server.text.toString() === before);
  return { server, a, tokens };
}

async function epochReset(server: Server, a: Client, tokens: string[]) {
  a.offline();
  server.reseed(server.text.toString());
  const opensBefore = server.opens;
  a.hello();
  const lastOpen = () => a.sent.filter(m => m.type === 'doc-open').pop() as Extract<AnyClientMessage, { type: 'doc-open' }>;
  await until('reset reopen', () => server.opens >= opensBefore + 2 && lastOpen().epoch === undefined && a.bound() && a.view.text === server.text.toString());
  assert.ok(a.pushes.length >= 1, 'the reset flushes through v1');
  assert.equal(a.view.text, server.text.toString(), 'device matches the new lineage');
  countOnce(server.text.toString(), tokens, 'after reset');
  assert.equal(server.text.toString().replace(/k[ab]\d+ /g, ''), `from mcp ${SEED}online tail `, 'the note is not duplicated by a merge');
}

async function switchGuard(server: Server, a: Client) {
  const before = server.text.toString();
  const updates = server.updatesFrom.get(a) ?? 0;
  a.view.path = 'Other.md';
  a.view.type('a different note');
  await sleep(30);
  assert.equal(server.text.toString(), before, 'a file swap never reaches the server');
  assert.equal(server.updatesFrom.get(a) ?? 0, updates, 'no update is sent for a file swap');
  assert.equal(a.ymgr.isBound(PATH), false, 'the doc is dropped after a swap');
  assert.ok(a.pending.some(([p, op]) => p === PATH && op === 'modify'), 'the swapped note is queued for v1');
}

async function dirtyEditorFallsBack() {
  const server = new Server(SEED);
  const a = new Client(server, SEED, 60);
  a.base = await sha256(SEED);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('doc-open sent', () => a.sent.some(m => m.type === 'doc-open'));
  a.view.text = a.view.text + 'typed before sync ';
  await until('bind after fallback', () => a.bound(), 5000);
  assert.ok(a.pushes.some(p => p.includes('typed before sync')), 'unsent typing goes through v1');
  assert.equal(server.text.toString().split('typed before sync').length - 1, 1, 'typing lands once');
  assert.equal(a.view.text, server.text.toString(), 'device matches server');
}

async function v1WhenOff() {
  const server = new Server(SEED);
  const a = new Client(server, SEED);
  a.hello(false);
  a.ymgr.viewChanged(a.view, PATH);
  await sleep(30);
  assert.equal(a.sent.length, 0, 'no doc messages without yjs');
  assert.equal(a.ymgr.isBound(PATH), false, 'nothing is bound without yjs');
}

async function deletedWithEdits() {
  const server = new Server(SEED);
  const a = new Client(server, SEED);
  a.base = await sha256(SEED);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('bind', () => a.bound());
  a.offline();
  a.view.type(a.view.text + 'unsent ');
  a.online = true;
  a.ymgr.onMessage({ type: 'doc-closed', noteId: server.noteId, reason: 'deleted' });
  await a.ymgr.settled();
  assert.ok(a.pending.some(([p, op]) => p === PATH && op === 'create'), 'unsent edits recreate a deleted note');
  assert.equal(a.bound(), false, 'the editor is unbound');
  assert.equal(a.view.text.endsWith('unsent '), true, 'the editor keeps the text');
}

async function tooLargeStaysV1() {
  const big = 'x'.repeat(1_000_001);
  const server = new Server('small');
  const a = new Client(server, big);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await sleep(30);
  assert.equal(a.sent.length, 0, 'a note over 1 MB never opens a doc');
}

async function engineSkipsBound() {
  const file = new TFile(PATH, SEED);
  let editorValue = SEED;
  let pushes = 0;
  let writes = 0;
  const editor = { getValue: () => editorValue, offsetToPos: () => ({ line: 0, ch: 0 }), transaction: () => { writes += 1; } };
  const app = {
    vault: {
      getAbstractFileByPath: (p: string) => (p === PATH ? file : null),
      getFiles: () => [file],
      read: async () => file.content,
      process: async () => { writes += 1; return ''; },
    },
    workspace: { getLeavesOfType: () => [{ view: { file, editor } }] },
  };
  const api = { push: async () => { pushes += 1; return { ok: { seq: 1, hash: '' } }; } };
  const store = new Map<string, string>();
  const bases = { read: async (id: string) => store.get(id) ?? null, write: async (id: string, c: string) => void store.set(id, c), remove: async () => undefined };
  const settings = { realtimeEnabled: true, realtimeToken: 't', onboarded: true, realtimeSeq: 0, syncAttachments: false, conflictBackups: false };
  const state = { pendingOps: {}, pendingRenames: {}, noteIds: { [PATH]: 'note-1' }, baseHashes: { 'note-1': 'old' }, snapshot: {} } as InstanceType<typeof SyncEngine>['state'];
  const events = { onProgress: () => undefined, onConflict: () => undefined, onConflictUpdated: () => undefined, onSaveState: () => undefined, onSeq: () => undefined, onMore: () => undefined, persist: async () => undefined };
  const Engine = SyncEngine as unknown as new (...args: unknown[]) => InstanceType<typeof SyncEngine>;
  const engine = new Engine(app, () => settings, () => false, api, bases, bases, events, state, () => true);
  editorValue = SEED + 'typed ';
  await engine.pushLive(PATH, editorValue);
  assert.equal(pushes, 0, 'bound notes skip v1 live pushes');
  await engine.onModify(file);
  assert.equal(Object.keys(state.pendingOps).length, 0, 'bound saves are not queued');
  await engine.applyDeltas([{ seq: 2, path: PATH, op: 'upsert', kind: 'note', hash: 'someone-else', content: 'other text' }]);
  assert.equal(writes, 0, 'bound notes are never written by v1');
  assert.equal(state.baseHashes['note-1'], 'old', 'a delta that differs keeps the base');
  const hash = await sha256(editorValue);
  await engine.applyDeltas([{ seq: 3, path: PATH, op: 'upsert', kind: 'note', hash, patch: 'x' }]);
  assert.equal(state.baseHashes['note-1'], hash, 'a matching flush delta moves the base');
  assert.equal(writes, 0, 'still no writes');
  engine.stop();
}

async function setup(seed = SEED, openTimeout = 10000) {
  const server = new Server(seed);
  const a = new Client(server, seed, 1, openTimeout);
  a.base = await sha256(seed);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('bind', () => a.bound());
  return { server, a };
}

async function silentServerFallsBack() {
  const server = new Server(SEED);
  server.silent = true;
  const a = new Client(server, SEED, 1, 80);
  a.base = await sha256(SEED);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('doc-open sent', () => a.sent.some(m => m.type === 'doc-open'));
  assert.equal(a.ymgr.isBound(PATH), true, 'bound while the open is in flight');
  a.view.text = SEED + 'typed while waiting ';
  await until('released after the open timeout', () => a.pushes.some(p => p.includes('typed while waiting')), 3000);
  server.silent = false;
  await until('bound once the server answers', () => a.bound(), 3000);
  assert.equal(server.text.toString().split('typed while waiting').length - 1, 1, 'typing lands once');
}

async function openErrorFallsBack() {
  const server = new Server(SEED);
  server.silent = true;
  const a = new Client(server, SEED, 1, 60000);
  a.base = await sha256(SEED);
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('doc-open sent', () => a.sent.some(m => m.type === 'doc-open'));
  a.view.text = SEED + 'typed before the error ';
  server.silent = false;
  a.ymgr.onMessage({ type: 'doc-error', reason: 'not-open', path: PATH });
  await until('error releases to v1', () => a.pushes.some(p => p.includes('typed before the error')), 3000);
  await until('reopened and bound', () => a.bound(), 3000);
}

async function updateErrorResyncs() {
  const { server, a } = await setup();
  const opens = server.opens;
  a.ymgr.onMessage({ type: 'doc-error', reason: 'not-open', noteId: server.noteId });
  a.ymgr.onMessage({ type: 'doc-error', reason: 'not-open', noteId: server.noteId });
  a.view.type(a.view.text + 'after resync ');
  await until('resynced', () => server.opens === opens + 1 && server.text.toString().endsWith('after resync '));
  assert.equal(a.bound(), true, 'the editor stays bound');
  await sleep(30);
  assert.equal(server.opens, opens + 1, 'two errors cause one reopen');
}

async function crlfStaysV1() {
  const server = new Server('one\r\ntwo\r\n');
  const a = new Client(server, 'one\ntwo\n');
  a.base = await sha256('one\ntwo\n');
  a.hello();
  a.ymgr.viewChanged(a.view, PATH);
  await until('doc-sync handled', () => a.sent.some(m => m.type === 'doc-close'));
  await sleep(20);
  assert.equal(a.bound(), false, 'a note with CRLF never binds');
  assert.equal(a.ymgr.isBound(PATH), false, 'a note with CRLF stays on v1');

  const live = await setup();
  diffInto(live.server.text, live.server.text.toString(), live.server.text.toString() + 'win\r\nline\r\n', 'import');
  await until('CRLF update releases the doc', () => !live.a.ymgr.isBound(PATH));
  assert.equal(live.a.bound(), false, 'the editor is unbound after a CRLF update');
  await sleep(30);
  assert.equal(live.a.ymgr.isBound(PATH), false, 'the note stays on v1 for the session');
}

async function remoteRenameWhileTyping() {
  const { server, a } = await setup();
  server.path = 'Moved.md';
  a.ymgr.onMessage({ type: 'doc-renamed', noteId: server.noteId, path: 'Moved.md' });
  await sleep(10);
  a.ymgr.refresh();
  assert.equal(a.ymgr.isBound(PATH), true, 'the old path still counts as live until the file moves');
  a.view.type(a.view.text + 'typed during rename ');
  await until('typing reaches the renamed doc', () => server.text.toString().endsWith('typed during rename '));
  await sleep(30);
  assert.equal(a.bound(), true, 'the editor stays bound');
  assert.ok(!a.pushedPaths.includes(PATH), 'nothing is pushed to the old path');
  assert.equal(a.pending.length, 0, 'nothing is queued for v1');
  a.view.path = 'Moved.md';
  a.ymgr.renamed(PATH, 'Moved.md');
  a.view.type(a.view.text + 'after move ');
  await until('typing after the move', () => server.text.toString().endsWith('after move '));
  assert.equal(a.bound(), true, 'still bound after the file moves');
}

async function localRenameKeepsDoc() {
  const { server, a } = await setup();
  a.view.path = 'Local.md';
  a.ymgr.renamed(PATH, 'Local.md');
  a.view.type(a.view.text + 'after local rename ');
  await until('typing reaches the server', () => server.text.toString().endsWith('after local rename '));
  await sleep(30);
  assert.equal(a.bound(), true, 'a local rename keeps the binding');
  assert.equal(a.pending.length, 0, 'a local rename queues nothing for v1');
  assert.ok(!a.pushedPaths.includes('Local.md'), 'no v1 push to the new path');
}

async function oneViewPerNote() {
  const { server, a } = await setup();
  const second = new FakeView(PATH, a.view.text);
  a.ymgr.viewChanged(second, PATH);
  await sleep(30);
  assert.equal(second.conf, null, 'a second view of the same note is not bound');
  a.ymgr.viewGone(a.view);
  a.view.conf = null;
  await until('the other view takes over', () => second.conf !== null);
  second.type(second.text + 'from second ');
  await until('second view reaches the server', () => server.text.toString().endsWith('from second '));
}

async function longPathSkipped() {
  const server = new Server(SEED);
  const a = new Client(server, SEED);
  a.view.path = 'x'.repeat(1100) + '.md';
  a.hello();
  a.ymgr.viewChanged(a.view, a.view.path);
  await sleep(30);
  assert.equal(a.sent.length, 0, 'a path over the limit never opens a doc');
}

async function staleDeltaIgnored() {
  const file = new TFile(PATH, 'version one\n');
  const app = {
    vault: {
      getAbstractFileByPath: (p: string) => (p === PATH ? file : null),
      getFiles: () => [file],
      read: async () => file.content,
      process: async (_f: unknown, fn: (d: string) => string) => { file.setContent(fn(file.content)); return file.content; },
    },
    workspace: { getLeavesOfType: () => [] },
  };
  const store = new Map<string, string>([['note-1', 'version one\n']]);
  const bases = { read: async (id: string) => store.get(id) ?? null, write: async (id: string, c: string) => void store.set(id, c), remove: async () => undefined };
  const settings = { realtimeEnabled: true, realtimeToken: 't', onboarded: true, realtimeSeq: 0, syncAttachments: false, conflictBackups: false };
  const state = { pendingOps: {}, pendingRenames: {}, noteIds: { [PATH]: 'note-1' }, baseHashes: { 'note-1': await sha256('version one\n') }, snapshot: {} } as InstanceType<typeof SyncEngine>['state'];
  let conflicts = 0;
  const events = { onProgress: () => undefined, onConflict: () => { conflicts += 1; }, onConflictUpdated: () => undefined, onSaveState: () => undefined, onSeq: () => undefined, onMore: () => undefined, persist: async () => undefined };
  const Engine = SyncEngine as unknown as new (...args: unknown[]) => InstanceType<typeof SyncEngine>;
  const engine = new Engine(app, () => settings, () => false, {}, bases, bases, events, state, () => false);
  await engine.applyDeltas([{ seq: 5, path: PATH, op: 'upsert', kind: 'note', hash: await sha256('version three\n'), content: 'version three\n' }]);
  assert.equal(file.content, 'version three\n', 'a newer delta lands');
  await engine.applyDeltas([{ seq: 4, path: PATH, op: 'upsert', kind: 'note', hash: await sha256('version two\n'), content: 'version two\n' }]);
  assert.equal(file.content, 'version three\n', 'an older delta that arrives late is ignored');
  assert.equal(conflicts, 0, 'no conflict from a late delta');
  engine.stop();
}

async function quietBindText() {
  const { quietReplace } = require('../src/realtime/editor') as typeof import('../src/realtime/editor');
  const { EditorState, Transaction } = require('@codemirror/state') as typeof import('@codemirror/state');
  let state = EditorState.create({ doc: 'stale local text\n' });
  let history: boolean | undefined;
  const view = {
    get state() { return state; },
    dispatch(spec: Parameters<typeof state.update>[0]) {
      const tr = state.update(spec);
      history = tr.annotation(Transaction.addToHistory);
      state = tr.state;
    },
  };
  quietReplace(view as never, 'fresh server text\n');
  assert.equal(state.doc.toString(), 'fresh server text\n', 'bind replaces the text');
  assert.equal(history, false, 'bind text stays out of undo history');
}

async function main() {
  const { server, a, tokens } = await offlineConvergence();
  await epochReset(server, a, tokens);
  await switchGuard(server, a);
  await dirtyEditorFallsBack();
  await v1WhenOff();
  await deletedWithEdits();
  await tooLargeStaysV1();
  await engineSkipsBound();
  await silentServerFallsBack();
  await openErrorFallsBack();
  await updateErrorResyncs();
  await crlfStaysV1();
  await remoteRenameWhileTyping();
  await localRenameKeepsDoc();
  await oneViewPerNote();
  await longPathSkipped();
  await quietBindText();
  await staleDeltaIgnored();
  console.log(`yjs checks passed (${tokens.length} offline and concurrent edits, reset, file swap, fallback, delete, size, engine, open timeout, CRLF, rename, split view and undo guards)`);
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
