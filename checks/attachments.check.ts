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
const { sha256 } = require('../src/sync/merge') as typeof import('../src/sync/merge');

type Engine = InstanceType<typeof SyncEngine>;
type FakeFile = InstanceType<typeof TFile>;
type Change = import('@shared/protocol').Change;

const PIC = 'img/cat.png';
const bytesOf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const textOf = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);

class Server {
  hash = '';
  stored: string | null = null;
  seq = 1;
  sentHash: string | null = null;
  duringDownload = () => undefined as void;
  failing = 0;
  puts = 0;
  ask(): Change {
    return { seq: 0, path: PIC, op: 'upsert', kind: 'blob', hash: this.hash, missing: true };
  }
  delta(): Change {
    return { seq: this.seq, path: PIC, op: 'upsert', kind: 'blob', hash: this.hash };
  }
  api() {
    return {
      getBlob: async () => {
        this.duringDownload();
        return this.stored === null ? null : { bytes: bytesOf(this.stored), hash: this.sentHash ?? this.hash };
      },
      putBlob: async (_path: string, bytes: ArrayBuffer, _id: string, baseHash: string | null) => {
        this.puts += 1;
        if (this.failing > 0) {
          this.failing -= 1;
          return { error: 'offline' };
        }
        const hash = await sha256(bytes);
        if (baseHash !== null && this.hash !== baseHash && this.hash !== hash) return { conflict: this.hash };
        this.hash = hash;
        this.stored = textOf(bytes);
        this.seq += 1;
        return { hash };
      },
      remove: async () => assert.fail('nothing may be deleted on the server'),
      list: async () => [{ path: PIC, hash: this.hash, deleted: false, noteId: null, kind: 'blob', size: 3, ...(this.stored === null ? { missing: true } : {}) }],
    };
  }
}

async function device(server: Server, content: string | null, state?: Engine['state']) {
  const files = new Map<string, FakeFile>();
  const copies: string[] = [];
  if (content !== null) files.set(PIC, new TFile(PIC, content));
  const vault = {
    getAbstractFileByPath: (p: string) => files.get(p) ?? null,
    getFiles: () => [...files.values()],
    readBinary: async (f: FakeFile) => bytesOf(f.content),
    modifyBinary: async (f: FakeFile, bytes: ArrayBuffer) => f.setContent(textOf(bytes)),
    createBinary: async (p: string, bytes: ArrayBuffer) => {
      const f = new TFile(p, textOf(bytes));
      files.set(p, f);
      return f;
    },
    createFolder: async () => undefined,
  };
  const app = { vault, workspace: { getLeavesOfType: () => [] }, fileManager: { trashFile: async () => assert.fail('no local file may be deleted') } };
  const settings = { realtimeEnabled: true, realtimeToken: 't', onboarded: true, realtimeSeq: 1, syncAttachments: true, conflictBackups: true, lastSyncedAt: 0 };
  const store = { read: async () => null, write: async () => undefined, remove: async () => undefined, writeBinary: async (_n: string, b: ArrayBuffer) => void copies.push(textOf(b)) };
  const events = { onProgress: () => undefined, onConflict: () => undefined, onConflictUpdated: () => undefined, onSaveState: () => undefined, onSeq: () => undefined, onMore: () => undefined, persist: async () => undefined };
  const Ctor = SyncEngine as unknown as new (...args: unknown[]) => Engine;
  const start = state ?? { pendingOps: {}, pendingRenames: {}, noteIds: { [PIC]: 'n1' }, baseHashes: content === null ? {} : { n1: await sha256(bytesOf(content)) }, snapshot: {} };
  const engine = new Ctor(app, () => settings, () => false, server.api(), store, store, events, start);
  engine.schedule = () => undefined;
  return { engine, files, copies, settings, text: () => files.get(PIC)?.content ?? null };
}

async function fresh(content = 'cat'): Promise<Server> {
  const server = new Server();
  server.hash = await sha256(bytesOf(content));
  return server;
}

async function main() {
  {
    const server = await fresh();
    const a = await device(server, 'cat');
    await a.engine.syncPending();
    assert.equal(server.puts, 0, 'an unchanged file is not uploaded on its own');
    server.failing = 1;
    await a.engine.applyDeltas([server.ask()]);
    await a.engine.syncPending();
    assert.equal(server.stored, null);
    assert.equal(a.engine.progress().pending, 1, 'a failed upload stays in line');
    const again = await device(server, 'cat', structuredClone(a.engine.state));
    await again.engine.syncPending();
    await again.engine.applyDeltas([server.ask()]);
    await again.engine.syncPending();
    assert.equal(server.stored, 'cat', 'after a restart the next request uploads it');
    assert.equal(again.engine.progress().pending, 0);
  }
  {
    const server = await fresh();
    const a = await device(server, 'cat');
    await a.engine.reconcile();
    await a.engine.syncPending();
    assert.equal(server.stored, 'cat', 'a full check uploads what the server is missing');
  }
  {
    const server = await fresh();
    const empty = await device(server, null);
    const edited = await device(server, 'dog', { pendingOps: {}, pendingRenames: {}, noteIds: { [PIC]: 'n1' }, baseHashes: { n1: 'older' }, snapshot: {} });
    for (const d of [empty, edited]) {
      await d.engine.applyDeltas([server.ask()]);
      await d.engine.reconcile();
    }
    assert.equal(server.puts, 0, 'only the version the server asked for is sent');
    assert.equal(empty.text(), null);
    assert.equal(edited.text(), 'dog', 'a file the server cannot send never replaces the local one');
    assert.deepEqual(edited.copies, [], 'and no copies pile up while it waits');
  }
  {
    const server = await fresh();
    const a = await device(server, 'cat');
    await a.engine.applyDeltas([server.ask()]);
    const b = await device(server, 'cat');
    b.files.get(PIC)?.setContent('new cat');
    b.engine.state.pendingOps[PIC] = 'modify';
    await b.engine.syncPending();
    await a.engine.syncPending();
    assert.equal(server.stored, 'new cat', 'an old copy never replaces a newer one');
    assert.equal(a.text(), 'new cat');
    assert.deepEqual(a.copies, [], 'taking the newer version is not reported as a conflict');
    const late = await device(server, 'new cat');
    await late.engine.applyDeltas([server.ask(), server.delta()]);
    const puts = server.puts;
    await late.engine.syncPending();
    assert.equal(server.puts, puts, 'a file another device already sent is not sent twice');
    const c = await device(server, 'my cat', { pendingOps: { [PIC]: 'modify' }, pendingRenames: {}, noteIds: { [PIC]: 'n1' }, baseHashes: { n1: 'older' }, snapshot: {} });
    await c.engine.applyDeltas([server.delta()]);
    assert.equal(c.text(), 'new cat');
    assert.deepEqual(c.copies, ['my cat'], 'a local change that lost is kept as a copy');
  }
  {
    const server = await fresh();
    const a = await device(server, 'cat');
    await a.engine.detectOfflineChanges();
    a.settings.syncAttachments = false;
    for (const restarted of [false, true]) {
      if (restarted) await a.engine.detectOfflineChanges();
      a.engine.onDelete(a.files.get(PIC) as never);
    }
    a.files.clear();
    a.settings.syncAttachments = true;
    await a.engine.detectOfflineChanges();
    await a.engine.syncPending();
    assert.deepEqual(a.engine.state.pendingOps, {}, 'turning off attachments on one device deletes nothing anywhere else');
  }
  {
    const server = await fresh('new cat');
    server.stored = 'new cat';
    const a = await device(server, 'cat');
    server.duringDownload = () => a.files.get(PIC)?.setContent('edited just now');
    await a.engine.applyDeltas([server.delta(), { ...server.delta(), seq: 3 }]);
    assert.equal(a.text(), 'new cat');
    assert.deepEqual(a.copies, ['edited just now'], 'an edit made during the download is kept as a copy');
    const b = await device(server, 'only here');
    b.engine.state.baseHashes = {};
    server.duringDownload = () => undefined;
    await b.engine.pullAll();
    await b.engine.pullAll();
    assert.equal(b.text(), 'new cat');
    assert.deepEqual(b.copies, ['only here'], 'using the files from the account keeps a copy of what they replace');
  }
  {
    const server = await fresh('new cat');
    const a = await device(server, 'cat');
    for (const [stored, hash] of [['', ''], ['<html>Sign in to this Wi-Fi</html>', ''], ['new c', server.hash]]) {
      server.stored = stored;
      server.sentHash = hash;
      await a.engine.applyDeltas([{ ...server.delta(), seq: (server.seq += 1) }]);
      await a.engine.pullAll();
      assert.equal(a.text(), 'cat', 'a broken download never replaces a file');
    }
  }
  console.log('attachment checks passed');
  process.exit(0);
}

void main().catch((e) => { console.error(e); process.exit(1); });
