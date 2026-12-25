import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const fakeUrl = pathToFileURL(join(__dirname, 'fakeObsidian.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'obsidian' ? { url: fakeUrl, shortCircuit: true } : next(specifier, context);
  },
});
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;

const { TFile } = require('./fakeObsidian') as typeof import('./fakeObsidian');
const { SyncEngine } = require('../src/sync/engine') as typeof import('../src/sync/engine');
const { DmpCtor, merge3, sha256 } = require('../src/sync/merge') as typeof import('../src/sync/merge');

type Change = import('@shared/protocol').Change;
type FakeFile = InstanceType<typeof TFile>;

const PATH = 'Plan.md';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const jitter = () => sleep(2 + Math.floor(Math.random() * 25));
const anchor = (w: string) => `Section ${w}: notes about ${w} that are long enough to anchor a patch.`;
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
const SEED = `# Plan\n\n${WORDS.map(anchor).join('\n\n')}\n`;

class Server {
  content = '';
  hash = '';
  seq = 0;
  noteId: string | undefined;
  log: Change[] = [];
  devices = new Set<Device>();

  async commit(content: string, from?: Device, noteId?: string) {
    this.apply(content, await sha256(content), from, noteId);
  }

  apply(content: string, hash: string, from?: Device, noteId?: string) {
    const prev = this.content;
    const prevHash = this.hash;
    this.content = content;
    this.hash = hash;
    this.noteId ??= noteId;
    this.seq += 1;
    const change: Change = { seq: this.seq, path: PATH, op: 'upsert', kind: 'note', hash: this.hash, size: content.length, noteId: this.noteId };
    const dmp = new DmpCtor();
    const patch = prev ? dmp.patch_toText(dmp.patch_make(prev, content)) : '';
    if (patch && patch.length < content.length) {
      change.patch = patch;
      change.baseHash = prevHash;
    } else {
      change.content = content;
    }
    this.log.push(change);
    for (const d of this.devices) if (d !== from) d.deliver(change);
  }

  async external(build: (text: string) => string, base: string) {
    for (;;) {
      const now = this.content;
      const merged = merge3(base, now, build(base));
      assert.ok(merged.clean, 'external write merges on the server');
      const hash = await sha256(merged.text);
      if (this.content !== now) continue;
      this.apply(merged.text, hash);
      return;
    }
  }
}

class FakeEditor {
  constructor(public value: string, private onChange: () => void) {}
  getValue() { return this.value; }
  offsetToPos(offset: number) {
    const before = this.value.slice(0, offset).split('\n');
    return { line: before.length - 1, ch: before[before.length - 1].length };
  }
  private toOffset(pos: { line: number; ch: number }) {
    const lines = this.value.split('\n');
    let at = 0;
    for (let i = 0; i < pos.line; i += 1) at += lines[i].length + 1;
    return at + pos.ch;
  }
  transaction(tx: { changes: { from: { line: number; ch: number }; to?: { line: number; ch: number }; text: string }[] }) {
    const spans = tx.changes.map(c => ({ from: this.toOffset(c.from), to: this.toOffset(c.to ?? c.from), text: c.text }));
    spans.sort((a, b) => b.from - a.from);
    for (const s of spans) this.value = this.value.slice(0, s.from) + s.text + this.value.slice(s.to);
    this.onChange();
  }
  type(text: string) {
    this.value = text;
    this.onChange();
  }
}

class Device {
  online = true;
  files = new Map<string, FakeFile>();
  adapter = new Map<string, string>();
  editor: FakeEditor | null = null;
  engine!: InstanceType<typeof SyncEngine>;
  settings = { realtimeEnabled: true, realtimeToken: 't', onboarded: true, realtimeSeq: 0, syncAttachments: false, conflictBackups: false, lastSyncedAt: 0 };
  state = { pendingOps: {}, pendingRenames: {}, noteIds: {}, baseHashes: {}, snapshot: {} } as InstanceType<typeof SyncEngine>['state'];
  conflicts: string[] = [];
  private pushTimer?: ReturnType<typeof setTimeout>;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private inbox: Promise<void> = Promise.resolve();

  constructor(readonly name: string, private server: Server) {
    server.devices.add(this);
  }

  private app() {
    const vault = {
      getAbstractFileByPath: (p: string) => this.files.get(p) ?? null,
      getFiles: () => [...this.files.values()],
      read: async (f: FakeFile) => f.content,
      process: async (f: FakeFile, fn: (d: string) => string) => {
        f.setContent(fn(f.content));
        if (this.editor && f.path === PATH) this.editor.type(f.content);
        setTimeout(() => void this.engine.onModify(f), 0);
        return f.content;
      },
      create: async (p: string, content: string) => {
        const f = new TFile(p, content);
        this.files.set(p, f);
        setTimeout(() => void this.engine.onCreate(f), 0);
        return f;
      },
      createFolder: async () => undefined,
      adapter: {
        exists: async (p: string) => this.adapter.has(p),
        read: async (p: string) => this.adapter.get(p) ?? '',
        write: async (p: string, c: string) => void this.adapter.set(p, c),
        remove: async (p: string) => void this.adapter.delete(p),
        mkdir: async () => undefined,
      },
    };
    const workspace = {
      getLeavesOfType: () => (this.editor ? [{ view: { file: this.files.get(PATH), editor: this.editor } }] : []),
    };
    return { vault, workspace };
  }

  private api() {
    const server = this.server;
    const offline = { error: { status: 0, message: 'offline' } };
    return {
      push: async (path: string, content: string, noteId: string | undefined, baseHash: string | null) => {
        await jitter();
        if (!this.online) return offline;
        const hash = await sha256(content);
        if (server.hash && baseHash !== null && server.hash !== baseHash && server.hash !== hash) {
          await jitter();
          return { conflict: { error: 'conflict', path, hash: server.hash, seq: server.seq, content: server.content } };
        }
        server.apply(content, hash, this, noteId);
        await jitter();
        return { ok: { seq: server.seq, hash } };
      },
      content: async (path: string) => (this.online ? { path, content: server.content, hash: server.hash, deleted: false } : null),
      bulk: async (paths: string[]) => (this.online ? paths.map(path => ({ path, content: server.content, hash: server.hash, deleted: false })) : null),
      list: async () => (this.online ? [{ path: PATH, hash: server.hash, deleted: false, noteId: server.noteId ?? null, kind: 'note', size: server.content.length }] : null),
    };
  }

  async start() {
    const bases = {
      read: async (id: string) => this.adapter.get(`base/${id}`) ?? null,
      write: async (id: string, c: string) => void this.adapter.set(`base/${id}`, c),
      remove: async (id: string) => void this.adapter.delete(`base/${id}`),
      writeBinary: async () => undefined,
    };
    const events = {
      onProgress: () => undefined,
      onConflict: (c: { path: string }) => void this.conflicts.push(c.path),
      onConflictUpdated: () => undefined,
      onSaveState: () => undefined,
      onSeq: (seq: number) => { this.settings.realtimeSeq = Math.max(this.settings.realtimeSeq, seq); },
      onMore: () => undefined,
      persist: async () => undefined,
    };
    const Engine = SyncEngine as unknown as new (...args: unknown[]) => InstanceType<typeof SyncEngine>;
    this.engine = new Engine(this.app(), () => this.settings, () => false, this.api(), bases, bases, events, this.state);
    await this.engine.detectOfflineChanges();
    await this.hello();
    const f = this.files.get(PATH);
    assert.ok(f, `${this.name} has the note`);
    this.editor = new FakeEditor(f.content, () => this.changed());
  }

  async hello() {
    this.online = true;
    if (this.engine.needsSync(this.server.seq)) {
      for (const ch of this.server.log.filter(c => c.seq > this.settings.realtimeSeq)) this.deliver(ch);
    }
    await this.engine.onHello(this.server.seq);
  }

  deliver(change: Change) {
    if (!this.online) return;
    this.inbox = this.inbox.then(jitter).then(() => {
      if (this.online) void this.engine.applyDeltas([change]);
    });
  }

  private changed() {
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      if (this.editor) void this.engine.pushLive(PATH, this.editor.getValue());
    }, 200);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      const f = this.files.get(PATH);
      if (!f || !this.editor || f.content === this.editor.getValue()) return;
      f.setContent(this.editor.getValue());
      void this.engine.onModify(f);
    }, 700);
  }

  type(w: string, token: string) {
    assert.ok(this.editor, `${this.name} has an editor`);
    const line = anchor(w);
    const text = this.editor.getValue();
    const at = text.indexOf(line);
    assert.ok(at >= 0, `${this.name} finds ${w}`);
    const end = text.indexOf('\n', at + line.length);
    const next = text.slice(0, end) + ` ${token}` + text.slice(end);
    this.editor.type(next);
  }

  close() {
    this.engine.stop();
    clearTimeout(this.pushTimer);
    clearTimeout(this.saveTimer);
    const f = this.files.get(PATH);
    if (f && this.editor && f.content !== this.editor.getValue()) f.setContent(this.editor.getValue());
    this.editor = null;
    this.online = false;
    this.state = JSON.parse(JSON.stringify(this.state));
  }

  idle() {
    return !this.pushTimer && !this.saveTimer && Object.keys(this.state.pendingOps).length === 0;
  }
}

async function main() {
  const server = new Server();
  await server.commit(SEED, undefined, 'server-id');
  const a = new Device('device A', server);
  const b = new Device('device B', server);
  await a.start();
  await b.start();
  const tokens: string[] = [];
  const mark = (prefix: string, i: number) => {
    const t = `${prefix}${String(i).padStart(2, '0')}`;
    tokens.push(t);
    return t;
  };

  let aiBase = '';
  let driveBase = '';
  for (let i = 0; i < 40; i += 1) {
    a.type('alpha', mark('ka', i));
    if (i % 2 === 0) b.type('lima', mark('kb', i));
    if (i === 5) aiBase = server.content;
    if (i === 12) await server.external(t => t.replace(anchor('foxtrot'), `${anchor('foxtrot')}\nAI wrote this line`), aiBase);
    if (i === 14) driveBase = server.content;
    if (i === 16) b.online = false;
    if (i === 20) await server.external(t => t.replace(anchor('delta'), `${anchor('delta')}\nDrive edit line`), driveBase);
    if (i === 24) await b.hello();
    if (i === 30) {
      a.close();
      await sleep(30);
      await a.start();
    }
    await sleep(i % 3 === 0 ? 150 : 60);
  }
  tokens.push('AI wrote this line', 'Drive edit line');

  for (let t = 0; t < 300; t += 1) {
    await sleep(100);
    const done = [a, b].every(d => d.idle() && d.editor?.getValue() === server.content);
    if (done && t > 10) break;
  }

  for (const d of [a, b]) {
    assert.deepEqual(d.conflicts, [], `${d.name} saw no conflict for separate edits`);
    assert.equal(d.editor?.getValue(), server.content, `${d.name} converged with the server`);
    assert.equal(d.state.noteIds[PATH], 'server-id', `${d.name} uses the server note id`);
  }
  for (const t of tokens) assert.equal(server.content.split(t).length - 1, 1, `"${t}" kept exactly once`);
  for (const w of WORDS) assert.ok(server.content.includes(anchor(w)), `${w} intact`);
  console.log(`conflict checks passed (${tokens.length} edits from two devices, an AI write, a Drive edit, offline and a restart)`);
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
