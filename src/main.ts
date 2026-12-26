import {
  Plugin, Notice, MarkdownView, MarkdownFileInfo, Editor, Platform, Modal, App, setIcon,
} from 'obsidian';
import type { Holder, Peer, YPeer } from '@shared/protocol';
import type { EditorView } from '@codemirror/view';
import { NeoSettings, DEFAULT_SETTINGS, PendingOps, Snapshot, SyncProgress, Conflict } from './types';
import { cleanSnapshot } from './snapshot';
import { isExcluded } from './exclude';
import { RealtimeClient, ConnectionState } from './realtime/client';
import { MergeConflictModal } from './realtime/conflictModal';
import { YManager } from './realtime/ydoc';
import { editorHost, yEditorExtension } from './realtime/editor';
import { OnboardingModal } from './onboarding';
import { WhatsNewModal, newer, notesSince } from './whatsNew';
import { SyncEngine } from './sync/engine';
import { SyncApi } from './sync/api';
import { describe } from './sync/errors';
import { BaseStore } from './sync/base';
import { Backups } from './backup';
import { ManualBackups, hostOf, plural } from './format';
import { registerIcons } from './icons';
import { FloatingButton, NoteBar, Status } from './widgets';
import { NeoSettingsTab } from './settings';
import { DEFAULT_BASE, HelloInfo, openExternal, otherSyncTools, platformId, readVaultId, writeVaultId } from './device';
import { syncSettings } from './settingsSync';

class ConfirmModal extends Modal {
  constructor(app: App, private title: string, private body: string, private yes: string, private no: string, private onYes: () => void, private onNo: () => void = () => undefined) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass('nimbus-onboard');
    this.contentEl.createEl('h2', { text: this.title });
    this.contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: this.body });
    const foot = this.contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    let chose = false;
    foot.createEl('button', { text: this.no }).onclick = () => this.close();
    foot.createEl('button', { cls: 'mod-cta', text: this.yes }).onclick = () => { chose = true; this.close(); this.onYes(); };
    const close = this.onClose.bind(this);
    this.onClose = () => { close(); if (!chose) this.onNo(); };
  }

  onClose() {
    this.contentEl.empty();
  }
}

interface Persisted {
  settings?: Partial<NeoSettings>;
  pendingOps?: PendingOps;
  pendingRenames?: Record<string, string>;
  snapshot?: Snapshot;
  noteIds?: Record<string, string>;
  baseHashes?: Record<string, string>;
}

export default class Nimbus extends Plugin {
  settings!: NeoSettings;
  engine!: SyncEngine;
  ymgr!: YManager<EditorView>;
  backups!: Backups;
  private settingsTab?: NeoSettingsTab;

  private statusEl?: HTMLElement;
  private realtime?: RealtimeClient;
  private connection: ConnectionState = 'closed';
  private progress: SyncProgress = { phase: 'idle', done: 0, total: 0, pending: 0, conflicts: 0, stuck: [] };

  private peers: Peer[] = [];
  private selfId = '';
  private lockHolders = new Map<string, { holder: Holder; until: number }>();
  private lockTtlMs = 15000;
  private activePath: string | null = null;
  private saveState: 'idle' | 'saving' | 'saved' = 'idle';
  private leaseTimer?: number;
  private lockSweep?: number;
  private idleTimer?: number;
  private savedTimer?: number;
  private savingTimer?: number;
  private bar = new NoteBar(this);
  private fab = new FloatingButton(this);
  private lastLockNotice = 0;
  private conflictOpen = false;
  private savingVisible = false;
  private liveTimers = new Map<string, number>();
  private liveContent = new Map<string, string>();
  private signedOutByDashboard = false;
  private rejected = '';
  private vaultMismatch = false;
  private vaultId = '';
  private settingsSyncing = false;
  settingsSyncNote = '';

  async onload() {
    registerIcons();
    await this.loadSettings();
    this.registerEditorExtension(yEditorExtension((view, path) => this.ymgr.viewChanged(view, path), (view) => this.ymgr.viewGone(view)));
    this.app.workspace.onLayoutReady(() => {
      void this.engine.detectOfflineChanges()
        .catch((e) => console.error('[Nimbus] offline scan failed', e))
        .then(() => {
          this.registerEvents();
          this.startRealtime();
        });
      this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.onActiveChange()));
      this.registerEvent(this.app.workspace.on('file-open', () => this.onActiveChange()));
      this.register(() => this.sizes.disconnect());
      this.registerEvent(this.app.workspace.on('layout-change', () => this.mountBar()));
      this.registerEvent(this.app.workspace.on('resize', () => this.mountBar()));
      this.registerEvent(this.app.workspace.on('editor-change', (editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
        const file = info.file;
        if (file && !this.ymgr.isBound(file.path)) this.scheduleLivePush(file.path, editor.getValue());
      }));
      const docs = new Set<Document>([this.app.workspace.containerEl.ownerDocument]);
      this.app.workspace.iterateAllLeaves((leaf) => { docs.add(leaf.getContainer().doc); });
      docs.forEach((doc) => this.guardDocument(doc));
      this.registerEvent(this.app.workspace.on('window-open', (win) => this.guardDocument(win.doc)));
      this.onActiveChange();
      this.showWhatsNew();
      window.setTimeout(() => void this.runBackup(), 60000);
    });
    this.registerInterval(window.setInterval(() => void this.runBackup(), 60 * 60000));
    this.addRibbonIcon('nimbus-cloud', 'Open Nimbus dashboard', () => this.openDashboard());
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('nimbus-status', 'mod-clickable');
    this.statusEl.onClickEvent(() => this.openSettings());
    this.updateStatus();
    this.registerInterval(window.setInterval(() => void this.runSettingsSync(), 10 * 60000));

    this.addCommand({ id: 'open-dashboard', name: 'Open dashboard', callback: () => this.openDashboard() });
    this.addCommand({ id: 'back-up-now', name: 'Back up now', callback: () => void this.backUpAndTell() });
    this.addCommand({ id: 'ai-activity', name: 'See what your AI changed', callback: () => this.openDashboard('/dashboard/ai') });
    this.addCommand({ id: 'fix-sync-errors', name: 'Fix sync errors', checkCallback: (checking) => {
      if (!this.progress.stuck.length) return false;
      if (!checking) void this.engine.fixSyncErrors();
      return true;
    } });
    this.addCommand({ id: 'resolve-conflicts', name: 'Resolve conflicts', checkCallback: (checking) => {
      if (!this.progress.conflicts) return false;
      if (!checking) this.openNextConflict();
      return true;
    } });

    this.settingsTab = new NeoSettingsTab(this.app, this);
    this.addSettingTab(this.settingsTab);

    this.registerObsidianProtocolHandler('nimbus', (params) => {
      const url = params.url?.trim();
      if (url && !/^wss?:\/\/[^\s/]+/i.test(url)) {
        new Notice('Nimbus: ignored a connect link with an invalid server address.');
        return;
      }
      const prevHost = hostOf(this.settings.realtimeUrl);
      if (url && prevHost && hostOf(url) !== prevHost) {
        new Notice(`Nimbus: this vault now points to ${hostOf(url)} instead of ${prevHost}. Nothing syncs until you finish setup. If you did not press Connect Obsidian, close setup and disconnect.`, 15000);
      }
      if (params.token) this.settings.realtimeToken = params.token;
      if (url) this.settings.realtimeUrl = url;
      this.settings.realtimeEnabled = true;
      this.settings.realtimeSeq = 0;
      this.settings.onboarded = false;
      void this.saveSettings().then(() => {
        this.startRealtime();
        this.openOnboarding();
      });
    });
  }

  private guardDocument(doc: Document) {
    this.registerDomEvent(doc, 'beforeinput', (e) => this.guardInput(e), true);
    this.registerDomEvent(doc, 'paste', (e) => this.guardInput(e), true);
  }

  private helloSeq = 0;
  private onboardProgress?: (p: SyncProgress) => void;
  private onboardingOpen = false;

  private showWhatsNew() {
    const s = this.settings;
    const current = this.manifest.version;
    const seen = s.seenVersion;
    if (seen === current || (seen && !newer(current, seen))) return;
    s.seenVersion = current;
    void this.saveSettings();
    if (!s.onboarded || !notesSince(current, seen).length) return;
    new WhatsNewModal(this.app, current, seen).open();
  }

  openOnboarding() {
    if (this.onboardingOpen) return;
    this.onboardingOpen = true;
    const modal = new OnboardingModal({
      app: this.app,
      settings: this.settings,
      deviceName: () => this.deviceName(),
      server: () => hostOf(this.settings.realtimeUrl),
      hidden: (p) => isExcluded(p, this.app.vault.configDir, this.settings.excludePaths),
      save: () => this.saveSettings(),
      preflight: () => this.engine.preflight(),
      run: async (strategy, onProgress) => {
        if (strategy === 'server') await this.backups.saveBefore();
        this.settings.onboarded = true;
        this.settings.realtimeSeq = 0;
        await this.saveSettings();
        this.onboardProgress = onProgress;
        try {
          if (strategy === 'server') await this.engine.pullAll();
          if (strategy === 'local') await this.engine.pushAll(true);
          await this.engine.reconcile();
          await this.engine.syncPending();
          this.noteSeq(this.helloSeq);
        } finally {
          this.onboardProgress = undefined;
        }
      },
    });
    const close = modal.onClose.bind(modal);
    modal.onClose = () => { this.onboardingOpen = false; close(); this.updateStatus(); };
    modal.open();
  }

  private noteSeq(seq: number) {
    if (seq > (this.settings.realtimeSeq ?? 0)) {
      this.settings.realtimeSeq = seq;
      this.realtime?.send({ type: 'ack', seq });
      void this.saveSettings();
    }
  }

  private deviceId(): string {
    if (!this.settings.deviceId) {
      this.settings.deviceId = 'd-' + crypto.randomUUID();
      void this.saveSettings();
    }
    return this.settings.deviceId;
  }

  private defaultDeviceName(): string {
    if (Platform.isAndroidApp) return 'Android';
    if (Platform.isIosApp) return Platform.isTablet ? 'iPad' : 'iPhone';
    if (Platform.isMacOS) return 'Mac';
    if (Platform.isWin) return 'Windows';
    if (Platform.isLinux) return 'Linux';
    return 'Desktop';
  }

  async runBackup(): Promise<void> {
    if (!this.settings.backupEnabled) return;
    try {
      await this.backups.runDaily(this.settings.backupRetentionDays);
    } catch (e) {
      console.error('[Nimbus] backup failed', e);
    }
  }

  async backUpNow(): Promise<{ ok: boolean; message: string; manual?: ManualBackups }> {
    if (!this.settings.realtimeToken || !this.settings.onboarded) return { ok: false, message: 'Connect this device first.' };
    if (this.connection === 'open') await this.engine.syncPending();
    const res = await this.engine.api.backupNow();
    if ('error' in res) return { ok: false, message: res.error, manual: res.manual };
    return { ok: true, message: res.created ? 'Your notes are backed up.' : 'Nothing changed since your last backup.', manual: res.manual };
  }

  async backUpAndTell(): Promise<boolean> {
    const res = await this.backUpNow().catch((e) => ({ ok: false, message: describe(e) }));
    new Notice(`Nimbus: ${res.message.charAt(0).toLowerCase()}${res.message.slice(1)}`);
    return res.ok;
  }

  connectionState(): ConnectionState {
    return this.connection;
  }

  syncProgress(): SyncProgress {
    return this.progress;
  }

  reconnect() {
    if (this.realtime && this.connection !== 'unauthorized') this.realtime.reconnectNow();
    else this.startRealtime();
  }

  deviceName(): string {
    return this.settings.deviceName?.trim() || this.defaultDeviceName();
  }

  apiBase(): string {
    return this.settings.realtimeUrl.replace(/^ws/, 'http').replace(/\/realtime.*$/, '');
  }

  openDashboard(path = '/dashboard') {
    openExternal((this.apiBase() || DEFAULT_BASE) + path);
  }

  connect() {
    this.openDashboard('/dashboard?connect=obsidian');
  }

  openSettings(tour = false) {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (!setting) return;
    setting.open();
    setting.openTabById(this.manifest.id);
    if (tour) window.setTimeout(() => this.settingsTab?.startTour(), 300);
  }

  isSignedOutFromDashboard(): boolean {
    return this.signedOutByDashboard;
  }

  rejectedReason(): string {
    return this.connection === 'open' ? '' : this.rejected;
  }

  isVaultMismatch(): boolean {
    return this.vaultMismatch;
  }

  onlinePeers(): Peer[] {
    return this.peers;
  }

  selfDeviceId(): string {
    return this.selfId;
  }

  syncToolsInUse(): string[] {
    return otherSyncTools(this.app);
  }

  confirmDisconnect() {
    new ConfirmModal(this.app, 'Disconnect this device?', 'Syncing stops on this device. No notes are deleted here or anywhere else, and you can connect again any time.', 'Disconnect', 'Cancel', () => void this.disconnect()).open();
  }

  async disconnect() {
    const s = this.settings;
    s.realtimeEnabled = false;
    s.realtimeToken = '';
    s.onboarded = false;
    s.realtimeSeq = 0;
    s.account = null;
    this.vaultMismatch = false;
    await this.saveSettings();
    this.startRealtime();
    this.updateStatus();
  }

  async renameDevice(name: string) {
    this.settings.deviceName = name.trim();
    await this.saveSettings();
    this.sendPresence();
    this.sendDeviceInfo();
    this.updateStatus();
  }

  private sendDeviceInfo(replaceVault = false) {
    if (!this.vaultId) return;
    this.realtime?.send({
      type: 'device-info',
      name: this.deviceName(),
      platform: platformId(),
      appVersion: this.manifest.version,
      vaultId: this.vaultId,
      ...(replaceVault ? { replaceVault: true } : {}),
    });
  }

  private applyHello(hello: HelloInfo) {
    if (!hello.account && !hello.plan) return;
    const prev = this.settings.account;
    const limits = hello.plan?.limits;
    this.settings.account = {
      email: hello.account?.email ?? prev?.email ?? '',
      name: hello.account?.name ?? prev?.name ?? '',
      planId: hello.plan?.id ?? prev?.planId ?? '',
      planName: hello.plan?.name ?? prev?.planName ?? '',
      settingsSync: typeof limits?.settingsSync === 'boolean' ? limits.settingsSync : prev?.settingsSync ?? null,
      attachmentMb: typeof limits?.attachmentMb === 'number' ? limits.attachmentMb : prev?.attachmentMb ?? null,
      backupDays: typeof limits?.backupDays === 'number' ? limits.backupDays : prev?.backupDays ?? null,
    };
    void this.saveSettings();
  }

  private async checkVault(hello: HelloInfo): Promise<boolean> {
    let local = await readVaultId(this.app);
    const remote = hello.vaultId ?? null;
    if (remote && local && remote !== local) {
      this.vaultId = local;
      this.onVaultMismatch();
      return false;
    }
    const stored = local;
    if (!local) local = remote ?? crypto.randomUUID();
    if (local !== stored) {
      try {
        await writeVaultId(this.app, local);
      } catch (e) {
        console.error('[Nimbus] could not save the vault id', e);
      }
    }
    this.vaultId = local;
    this.sendDeviceInfo();
    return true;
  }

  private onVaultMismatch() {
    if (this.vaultMismatch) return;
    this.vaultMismatch = true;
    this.settings.onboarded = false;
    this.updateStatus();
    new ConfirmModal(
      this.app,
      'Your account already has another vault',
      'Nimbus keeps one vault for each account. You can use this vault instead. In the next step you choose how to combine the notes, and nothing changes until then.',
      'Use this vault',
      'Cancel',
      () => void this.replaceVault(),
      () => void this.disconnect(),
    ).open();
  }

  async replaceVault() {
    if (!this.vaultId) this.vaultId = (await readVaultId(this.app)) ?? crypto.randomUUID();
    try {
      await writeVaultId(this.app, this.vaultId);
    } catch (e) {
      console.error('[Nimbus] could not save the vault id', e);
    }
    this.sendDeviceInfo(true);
    this.vaultMismatch = false;
    this.settings.realtimeSeq = 0;
    await this.saveSettings();
    this.updateStatus();
    this.openOnboarding();
  }

  async runSettingsSync(manual = false): Promise<void> {
    const s = this.settings;
    if (!s.settingsSync || !s.onboarded || this.connection !== 'open' || this.settingsSyncing) return;
    if (s.account?.settingsSync === false) return;
    this.settingsSyncing = true;
    try {
      const res = await syncSettings(this.app, this.engine.api, s.settingsSyncHashes);
      if ('planRequired' in res) {
        s.settingsSync = false;
        this.settingsSyncNote = res.planRequired;
        if (manual) new Notice(`Nimbus: ${res.planRequired}`);
      } else if ('error' in res) {
        this.settingsSyncNote = res.error;
        if (manual) new Notice(`Nimbus: ${res.error}`);
      } else {
        this.settingsSyncNote = '';
        if (res.pulled) new Notice('Nimbus: settings from your other devices arrived. Restart Obsidian to apply them.', 8000);
      }
      await this.saveSettings();
    } catch (e) {
      console.error('[Nimbus] settings sync failed', e);
    } finally {
      this.settingsSyncing = false;
      this.settingsTab?.renderLive();
    }
  }

  startRealtime() {
    this.ymgr.onDisconnect();
    this.realtime?.stop();
    this.realtime = undefined;
    this.peers = [];
    this.signedOutByDashboard = false;
    this.rejected = '';
    this.vaultMismatch = false;
    this.lockHolders.clear();
    window.clearInterval(this.leaseTimer);
    window.clearInterval(this.lockSweep);
    const { realtimeEnabled, realtimeUrl, realtimeToken } = this.settings;
    if (!realtimeEnabled || !realtimeUrl || !realtimeToken) {
      this.connection = 'closed';
      this.mountBar();
      return;
    }
    const sep = realtimeUrl.includes('?') ? '&' : '?';
    const url = `${realtimeUrl}${sep}deviceId=${encodeURIComponent(this.deviceId())}&device=${encodeURIComponent(this.deviceName())}`;
    this.realtime = new RealtimeClient(url, realtimeToken, {
      onDelta: (changes) => void this.ymgr.settled().then(() => this.engine.applyDeltas(changes)),
      onDoc: (msg) => this.ymgr.onMessage(msg),
      onHello: (hello) => {
        this.rejected = '';
        this.lockTtlMs = hello.lockTtlMs;
        this.helloSeq = hello.currentSeq;
        this.applyHello(hello);
        this.sendPresence();
        void this.checkVault(hello).then((ok) => {
          const yjs = ok && hello.yjs === true;
          this.capsSent = false;
          this.ymgr.onHello(yjs);
          this.sendCaps();
          if (!ok) return;
          if ((hello as { resync?: boolean }).resync) this.settings.realtimeSeq = 0;
          if (this.engine.needsSync(hello.currentSeq)) this.realtime?.send({ type: 'sync', seq: this.settings.realtimeSeq });
          void this.engine.onHello(hello.currentSeq);
          void this.runSettingsSync();
          this.updateStatus();
        });
      },
      onVaultMismatch: () => this.onVaultMismatch(),
      onSignedOut: () => { this.signedOutByDashboard = true; },
      onRejected: (reason) => {
        this.rejected = reason.trim() || 'This account has reached its device limit. Remove a device from the dashboard, then reconnect.';
        this.updateStatus();
      },
      onPresence: (self, peers) => {
        this.selfId = self;
        this.peers = peers;
        this.renderWidgets();
        this.settingsTab?.renderLive();
      },
      onLock: (path, holder, ttl) => {
        if (holder) this.lockHolders.set(path, { holder, until: Date.now() + (ttl ?? this.lockTtlMs) });
        else this.lockHolders.delete(path);
        if (path === this.activePath) this.renderWidgets();
      },
      onState: (state) => {
        const was = this.connection;
        this.connection = state;
        if (state !== 'open') this.ymgr.onDisconnect();
        if (state === 'unauthorized' && was !== 'unauthorized') {
          new Notice(this.signedOutByDashboard
            ? 'Nimbus: this device was signed out from the dashboard. Open Nimbus settings and press Connect.'
            : 'Nimbus: this device is signed out. Open Nimbus settings and press Connect.', 10000);
        }
        this.updateStatus();
      },
      probe: () => this.engine.api.probe(),
    });
    this.realtime.start();
    this.leaseTimer = window.setInterval(() => {
      if (this.activePath && this.realtime) {
        const lock = this.lockHolders.get(this.activePath);
        const quiet = this.ymgr.isBound(this.activePath) && !this.v1Present();
        if (lock && lock.holder.deviceId === this.selfId && !quiet) this.realtime.send({ type: 'lock', path: this.activePath });
      }
    }, 8000);
    this.lockSweep = window.setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [path, lock] of this.lockHolders) {
        if (lock.until < now) { this.lockHolders.delete(path); changed = changed || path === this.activePath; }
      }
      if (changed) this.renderWidgets();
    }, 3000);
    this.mountBar();
  }

  private holderOf(path: string | null): Holder | null {
    if (!path) return null;
    const lock = this.lockHolders.get(path);
    if (!lock || lock.until < Date.now()) return null;
    return lock.holder;
  }

  private sendPresence() {
    this.realtime?.send({ type: 'presence', device: this.deviceName(), editing: this.activePath });
  }

  private onActiveChange() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const path = view?.file?.path ?? null;
    if (path !== this.activePath) {
      const prev = this.activePath;
      this.activePath = path;
      if (prev && this.realtime) this.realtime.send({ type: 'unlock', path: prev });
      this.sendPresence();
    }
    this.ymgr.refresh();
    this.sendCaps();
    this.mountBar();
  }

  private capsSent = false;

  private sendCaps() {
    if (!this.realtime?.open) return;
    const path = this.activePath;
    const yjs = this.ymgr.isLive() && (!path || this.ymgr.isBound(path));
    if (yjs === this.capsSent) return;
    this.capsSent = yjs;
    this.realtime.send({ type: 'caps', yjs });
  }

  private scheduleLivePush(path: string, content: string) {
    if (!this.settings.realtimeEnabled || !this.settings.realtimeToken) return;
    if (this.exclude(path)) return;
    this.liveContent.set(path, content);
    const existing = this.liveTimers.get(path);
    if (existing) window.clearTimeout(existing);
    this.liveTimers.set(path, window.setTimeout(() => {
      this.liveTimers.delete(path);
      const c = this.liveContent.get(path);
      this.liveContent.delete(path);
      if (c != null) void this.engine.pushLive(path, c);
    }, 200));
  }

  private v1Present(): boolean {
    return this.peers.some((p) => p.deviceId !== this.selfId && !(p as YPeer).yjs);
  }

  private blockingHolder(path: string | null): Holder | null {
    const holder = this.holderOf(path);
    if (!holder || holder.deviceId === this.selfId) return null;
    if (path && this.ymgr.isBound(path) && this.peers.some((p) => p.deviceId === holder.deviceId && (p as YPeer).yjs)) return null;
    return holder;
  }

  private guardInput(e: Event) {
    const path = this.activePath;
    if (!path || !this.realtime) return;
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('.cm-editor')) return;
    if (this.ymgr.isBound(path) && !this.v1Present()) return;
    const holder = this.blockingHolder(path);
    if (holder) {
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - this.lastLockNotice > 2500) {
        this.lastLockNotice = now;
        new Notice(`${holder.device} is editing this note right now`);
      }
      return;
    }
    this.realtime.send({ type: 'lock', path });
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.activePath && this.realtime) this.realtime.send({ type: 'unlock', path: this.activePath });
    }, 12000);
  }

  setSaveState(state: 'idle' | 'saving' | 'saved') {
    this.saveState = state;
    window.clearTimeout(this.savedTimer);
    window.clearTimeout(this.savingTimer);
    if (state === 'saving') {
      this.savingVisible = false;
      this.renderWidgets();
      this.savingTimer = window.setTimeout(() => { this.savingVisible = true; this.renderWidgets(); }, 400);
      return;
    }
    this.savingVisible = false;
    this.renderWidgets();
    if (state === 'saved') {
      this.savedTimer = window.setTimeout(() => {
        this.saveState = 'idle';
        this.renderWidgets();
      }, 2500);
    }
  }

  async syncNow(): Promise<boolean> {
    if (this.connection !== 'open') this.reconnect();
    await this.engine.reconcile();
    await this.engine.syncPending();
    this.updateStatus();
    return this.progress.phase !== 'offline' && !this.progress.stuck.length;
  }

  private watchSizes(view: MarkdownView | null) {
    const els = [view?.containerEl, view?.containerEl.querySelector('.view-header'), window.document.querySelector('.mobile-navbar')].filter((el): el is Element => !!el);
    if (els.length === this.watched.length && els.every((el, i) => el === this.watched[i])) return;
    this.watched = els;
    this.sizes.disconnect();
    els.forEach((el) => this.sizes.observe(el));
  }

  mountBar() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    this.watchSizes(view);
    this.bar.mount(view);
    this.fab.mount();
    this.renderReadonly();
  }

  openPath(): string | null {
    return this.activePath;
  }

  lockInfo(): { holder: Holder | null; blocked: boolean } {
    return { holder: this.holderOf(this.activePath), blocked: !!this.blockingHolder(this.activePath) };
  }

  attentionCount(): number {
    return this.progress.stuck.length + this.progress.conflicts;
  }

  private renderReadonly() {
    this.app.workspace.getActiveViewOfType(MarkdownView)?.contentEl.toggleClass('nimbus-readonly', this.lockInfo().blocked);
  }

  private renderWidgets() {
    this.renderReadonly();
    this.bar.render();
    this.fab.render();
  }

  private watched: Element[] = [];
  private sizes = new ResizeObserver(() => this.mountBar());
  private conflictModal?: { path: string; modal: MergeConflictModal };

  resolveConflicts() {
    this.openNextConflict();
  }

  private openNextConflict() {
    if (this.conflictOpen) return;
    const c: Conflict | undefined = this.engine.nextConflict();
    if (!c) return;
    this.conflictOpen = true;
    const remaining = this.progress.conflicts - 1;
    const advance = () => {
      this.conflictOpen = false;
      this.conflictModal = undefined;
      window.setTimeout(() => this.openNextConflict(), 150);
    };
    const modal = new MergeConflictModal(this.app, c.path, c.mine, c.theirs, Math.max(0, remaining), {
      onKeepMine: () => { void this.engine.keepMine(c.path).then(advance); },
      onKeepTheirs: () => { void this.engine.keepTheirs(c.path).then(advance); },
      onMerge: (text, lossless) => { void this.engine.resolveConflict(c.path, text, lossless).then(advance); },
      onDismissed: advance,
    });
    this.conflictModal = { path: c.path, modal };
    modal.open();
  }

  private onConflictUpdated(c: Conflict) {
    if (this.conflictModal?.path === c.path) this.conflictModal.modal.update(c.mine, c.theirs);
  }

  onunload() {
    this.conflictModal?.modal.close();
    this.conflictOpen = true;
    if (this.activePath) this.realtime?.send({ type: 'unlock', path: this.activePath });
    this.realtime?.stop();
    this.engine.stop();
    this.ymgr.stop();
    window.clearInterval(this.leaseTimer);
    window.clearInterval(this.lockSweep);
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.savedTimer);
    window.clearTimeout(this.savingTimer);
    this.bar.destroy();
    this.fab.destroy();
    void this.saveSettings();
  }

  private registerEvents() {
    this.registerEvent(this.app.vault.on('create', f => void this.engine.onCreate(f)));
    this.registerEvent(this.app.vault.on('modify', f => void this.engine.onModify(f)));
    this.registerEvent(this.app.vault.on('delete', f => this.engine.onDelete(f)));
    this.registerEvent(this.app.vault.on('rename', (f, old) => {
      this.engine.onRename(f, old);
      this.ymgr.renamed(old, f.path);
    }));
  }

  exclude(path: string): boolean {
    return isExcluded(path, this.app.vault.configDir, this.settings.excludePaths, this.settings.excludeFolders);
  }

  status(): Status {
    const p = this.progress;
    const s = this.settings;
    const n = this.attentionCount();
    if (!s.realtimeEnabled || !s.realtimeToken) return { tone: 'off', icon: 'nimbus-cloud', label: 'Signed out', detail: 'Connect this device to start syncing.' };
    if (this.connection === 'unauthorized') {
      return { tone: 'warn', icon: 'nimbus-signed-out', label: 'Signed out', detail: this.signedOutByDashboard ? 'You signed this device out from the dashboard. Connect it again to keep syncing.' : 'Connect this device again to keep syncing. Your notes are safe here.' };
    }
    const attention = (detail: string): Status => ({ tone: 'warn', icon: 'nimbus-warning', label: 'Needs attention', detail });
    if (this.vaultMismatch) return attention('Your account already has another vault. Choose which one to use.');
    if (this.rejectedReason()) return attention(this.rejectedReason());
    if (this.connection === 'closed') return { tone: 'offline', icon: 'nimbus-offline', label: 'Offline', detail: 'Keep writing. Your changes sync when you are back online.' };
    if (this.connection === 'connecting') return { tone: 'busy', icon: 'nimbus-sync', label: 'Syncing', detail: 'Connecting to Nimbus.', spin: true };
    if (!s.onboarded) return attention('Finish setup to start syncing.');
    if (n) return attention(`${plural(n, 'file')} could not sync yet. Everything is safe on this device.`);
    const big = p.phase === 'pushing' && p.total > 3;
    if (big || p.phase === 'pulling' || p.phase === 'reconciling') return { tone: 'busy', icon: 'nimbus-sync', label: 'Syncing', detail: 'You can keep writing while this finishes.', spin: true, done: p.done, total: p.total };
    if (p.pending) return { tone: 'busy', icon: 'nimbus-sync', label: 'Syncing', detail: `${plural(p.pending, 'change')} on the way.`, spin: true };
    return { tone: 'ok', icon: 'nimbus-synced', label: 'Synced', detail: 'Every change is saved.' };
  }

  barStatus(): Status {
    const st = this.status();
    if (st.total || st.tone === 'warn' || st.tone === 'offline') return st;
    if (this.saveState === 'saving' && this.savingVisible) return { tone: 'busy', icon: 'nimbus-spinner', label: 'Saving', detail: 'Saving your last edit.', spin: true };
    if (this.saveState === 'saved') return { tone: 'ok', icon: 'nimbus-saved', label: 'Saved', detail: 'Your last edit is saved.' };
    if (this.saveState === 'saving' && this.connection === 'open') return { tone: 'ok', icon: 'nimbus-synced', label: 'Synced', detail: 'Every change is saved.' };
    return st;
  }

  updateStatus() {
    if (!this.statusEl) return;
    const st = this.status();
    const sig = `${st.icon}|${st.label}|${st.detail}`;
    if (this.statusEl.dataset.sig !== sig) {
      this.statusEl.dataset.sig = sig;
      this.statusEl.empty();
      setIcon(this.statusEl.createSpan({ cls: 'nimbus-ic' + (st.spin ? ' nimbus-spin' : '') }), st.icon);
      this.statusEl.createSpan({ text: st.label });
      this.statusEl.setAttr('aria-label', `Nimbus: ${st.detail}`);
      this.statusEl.setAttr('data-tooltip-position', 'top');
      this.statusEl.dataset.tone = st.tone;
    }
    this.renderWidgets();
    this.settingsTab?.renderLive();
  }

  async loadSettings() {
    const raw: unknown = await this.loadData();
    const saved = raw as Persisted | null;
    const known: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(saved?.settings ?? {}) as [string, unknown][]) if (k in DEFAULT_SETTINGS) known[k] = v;
    this.settings = { ...DEFAULT_SETTINGS, ...(known as Partial<NeoSettings>) };
    if (saved?.settings?.fabEnabled === undefined) this.settings.fabEnabled = Platform.isMobile;
    this.settings.realtimeUrl = this.settings.realtimeUrl.replace("//mcp-obsidian.heyswapnil.in/", "//nimbus.heyswapnil.in/");
    if (saved?.settings && saved.settings.onboarded === undefined) this.settings.onboarded = (saved.settings.realtimeSeq ?? 0) > 0;
    const state = {
      pendingOps: saved?.pendingOps ?? {},
      pendingRenames: saved?.pendingRenames ?? {},
      noteIds: saved?.noteIds ?? {},
      baseHashes: saved?.baseHashes ?? {},
      snapshot: cleanSnapshot(this.app, saved?.snapshot),
    };
    const api = new SyncApi(() => this.apiBase(), () => this.settings.realtimeToken, () => this.deviceId());
    const bases = new BaseStore(this.app, `${this.app.vault.configDir}/plugins/${this.manifest.id}/base`);
    const backups = new BaseStore(this.app, `${this.app.vault.configDir}/plugins/${this.manifest.id}/conflict-backups`);
    this.backups = new Backups(this.app, `${this.app.vault.configDir}/plugins/${this.manifest.id}/backups`);
    this.engine = new SyncEngine(this.app, () => this.settings, (p) => this.exclude(p), api, bases, backups, {
      onProgress: (p) => { this.progress = p; this.onboardProgress?.(p); this.updateStatus(); if (p.conflicts && !this.onboardingOpen) this.openNextConflict(); },
      onConflict: () => { if (!this.onboardingOpen) this.openNextConflict(); },
      onConflictUpdated: (c) => this.onConflictUpdated(c),
      onSaveState: (s) => this.setSaveState(s),
      onMore: (seq) => this.realtime?.send({ type: 'sync', seq }),
      onSeq: (seq) => this.noteSeq(seq),
      persist: () => this.saveSettings(),
    }, state, (p) => this.ymgr?.isBound(p) ?? false);
    this.ymgr = new YManager(editorHost({
      engine: this.engine,
      send: (msg) => this.realtime?.send(msg),
      ready: () => !!this.realtime?.open && this.settings.onboarded && this.settings.realtimeEnabled,
      inScope: (p) => !this.exclude(p),
      changed: () => this.sendCaps(),
    }));
  }

  private saveQueued = false;
  async saveSettings() {
    if (this.saveQueued) return;
    this.saveQueued = true;
    await new Promise((r) => window.setTimeout(r, 150));
    this.saveQueued = false;
    const s = this.engine?.state;
    await this.saveData({
      settings: this.settings,
      pendingOps: this.engine?.opsToSave() ?? {},
      pendingRenames: s?.pendingRenames ?? {},
      noteIds: s?.noteIds ?? {},
      baseHashes: s?.baseHashes ?? {},
      snapshot: s?.snapshot ?? {},
    } satisfies Persisted);
  }
}
