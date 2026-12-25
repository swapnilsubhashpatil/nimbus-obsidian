import {
  Plugin, Notice, MarkdownView, MarkdownFileInfo, Editor, Platform, Modal, App, setIcon, sanitizeHTMLToDom,
} from 'obsidian';
import type { Holder, Peer, YPeer } from '@shared/protocol';
import type { EditorView } from '@codemirror/view';
import { NeoSettings, DEFAULT_SETTINGS, PendingOps, Snapshot, WidgetAnchor, FabAction, SyncProgress, Conflict } from './types';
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
import { hostOf } from './format';
import { NeoSettingsTab } from './settings';
import { DEFAULT_BASE, HelloInfo, openExternal, otherSyncTools, platformId, readVaultId, writeVaultId } from './device';
import { syncSettings } from './settingsSync';

class ConfirmModal extends Modal {
  constructor(app: App, private title: string, private body: string, private yes: string, private no: string, private onYes: () => void, private onNo: () => void = () => undefined) {
    super(app);
  }

  onOpen() {
    this.contentEl.createEl('h2', { text: this.title });
    this.contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: this.body });
    const foot = this.contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    let chose = false;
    foot.createEl('button', { text: this.no }).onclick = () => this.close();
    foot.createEl('button', { cls: 'mod-warning', text: this.yes }).onclick = () => { chose = true; this.close(); this.onYes(); };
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
  private barEl?: HTMLElement;
  private fabEl?: HTMLElement;
  private snapLayerEl?: HTMLElement;
  private popoverEl?: HTMLElement;
  private fabOpen = false;
  private lastLockNotice = 0;
  private conflictOpen = false;
  private savingVisible = false;
  private dragging = false;
  private lastBarSig = '';
  private lastFabSig = '';
  private liveTimers = new Map<string, number>();
  private liveContent = new Map<string, string>();
  private signedOutByDashboard = false;
  private rejected = '';
  private vaultMismatch = false;
  private vaultId = '';
  private settingsSyncing = false;
  settingsSyncNote = '';

  private static readonly FAB_ACTIONS: { key: FabAction; icon: string; label: string }[] = [
    { key: 'resync', icon: 'refresh-cw', label: 'Resync now' },
    { key: 'fixErrors', icon: 'wrench', label: 'Fix sync errors' },
    { key: 'dashboard', icon: 'layout-dashboard', label: 'Open dashboard' },
  ];

  async onload() {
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
      this.registerEvent(this.app.workspace.on('layout-change', () => this.mountBar()));
      this.registerEvent(this.app.workspace.on('editor-change', (editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
        const file = info.file;
        if (file && !this.ymgr.isBound(file.path)) this.scheduleLivePush(file.path, editor.getValue());
      }));
      this.onActiveChange();
      this.showWhatsNew();
      window.setTimeout(() => void this.runBackup(), 60000);
    });
    this.registerInterval(window.setInterval(() => void this.runBackup(), 60 * 60000));
    this.registerDomEvent(activeDocument, 'beforeinput', (e) => this.guardInput(e), true);
    this.registerDomEvent(activeDocument, 'paste', (e) => this.guardInput(e), true);
    this.registerDomEvent(activeDocument, 'keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.popoverEl) this.closePopover();
      if (this.fabOpen) { this.fabOpen = false; this.renderFab(); }
    });
    this.registerDomEvent(window, 'resize', () => this.renderFab());

    this.addRibbonIcon('cloud', 'Nimbus: sync now', () => void this.resync());
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('nimbus-status', 'mod-clickable');
    this.statusEl.onClickEvent(() => this.openSettings());
    this.updateStatus();
    this.registerInterval(window.setInterval(() => void this.runSettingsSync(), 10 * 60000));

    this.addCommand({ id: 'sync-now', name: 'Resync now', callback: () => void this.resync() });
    this.addCommand({ id: 'fix-sync-errors', name: 'Fix sync errors', callback: () => void this.engine.fixSyncErrors() });
    this.addCommand({ id: 'reconnect', name: 'Reconnect', callback: () => this.startRealtime() });
    this.addCommand({ id: 'open-dashboard', name: 'Open dashboard', callback: () => this.openDashboard() });
    this.addCommand({ id: 'push-all', name: 'Push all to server', callback: () => void this.engine.pushAll() });
    this.addCommand({ id: 'pull-all', name: 'Pull all from server', callback: () => void this.engine.pullAll() });
    this.addCommand({ id: 'resolve-conflicts', name: 'Resolve pending conflicts', callback: () => this.openNextConflict() });
    this.addCommand({ id: 'settings-tour', name: 'Show settings tour', callback: () => this.openSettings(true) });
    this.addCommand({ id: 'clean-conflict-files', name: 'Remove old conflict files', callback: () => { void this.engine.cleanupOldConflictFiles().then(n => new Notice(`Nimbus: removed ${n} old conflict file${n === 1 ? '' : 's'}`)); } });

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

  async runBackup(force = false): Promise<void> {
    if (!force && !this.settings.backupEnabled) return;
    try {
      if (force) {
        await this.backups.create();
        await this.backups.prune(this.settings.backupRetentionDays);
      } else {
        await this.backups.runDaily(this.settings.backupRetentionDays);
      }
    } catch (e) {
      console.error('[Nimbus] backup failed', e);
      if (force) new Notice(`Nimbus: backup failed. ${describe(e)}`);
    }
  }

  connectionState(): ConnectionState {
    return this.connection;
  }

  syncProgress(): SyncProgress {
    return this.progress;
  }

  peerCount(): number {
    return this.peers.length;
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
    new ConfirmModal(this.app, 'Disconnect this device?', 'This device stops syncing. Your notes stay in this vault and on your other devices.', 'Disconnect', 'Cancel', () => void this.disconnect()).open();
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
      'This account is linked to a different vault',
      'Replace it with this vault, or cancel. If you replace it, you choose how to combine the notes next.',
      'Replace with this vault',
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

  async resync() {
    await this.engine.reconcile();
    await this.engine.syncPending();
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
        this.renderBar();
        this.settingsTab?.renderLive();
      },
      onLock: (path, holder, ttl) => {
        if (holder) this.lockHolders.set(path, { holder, until: Date.now() + (ttl ?? this.lockTtlMs) });
        else this.lockHolders.delete(path);
        if (path === this.activePath) this.renderBar();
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
      if (changed) this.renderBar();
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

  private static readonly AVATAR_VARS = [
    '--color-red', '--color-orange', '--color-yellow', '--color-green',
    '--color-cyan', '--color-blue', '--color-purple', '--color-pink',
  ];

  private avatarColor(id: string): string {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `var(${Nimbus.AVATAR_VARS[h % Nimbus.AVATAR_VARS.length]})`;
  }

  private deviceSvg(name: string): string | null {
    const n = (name || '').toLowerCase();
    if (/iphone|ipad|ios|mac|apple/.test(n)) {
      return '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16.365 1.43c0 1.14-.42 2.2-1.12 2.98-.85.94-2.22 1.66-3.35 1.57-.14-1.12.42-2.28 1.09-3 .76-.82 2.09-1.44 3.24-1.55.03.33.14.66.14 0zM20.9 17.03c-.55 1.26-.82 1.82-1.53 2.94-.99 1.56-2.39 3.5-4.12 3.51-1.54.02-1.93-1-4.02-.99-2.09.01-2.52 1.01-4.06.99-1.73-.01-3.06-1.76-4.05-3.32-2.77-4.37-3.06-9.5-1.35-12.22 1.21-1.94 3.13-3.08 4.93-3.08 1.84 0 3 1.01 4.52 1.01 1.48 0 2.38-1.01 4.51-1.01 1.6 0 3.3.87 4.51 2.38-3.96 2.17-3.32 7.84.23 9.31z"/></svg>';
    }
    if (/windows|win/.test(n)) {
      return '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M0 3.45 9.6 2.1v9.4H0V3.45zM10.75 1.93 24 0v11.4H10.75V1.93zM0 12.6h9.6v9.4L0 20.7V12.6zM10.75 12.6H24V24l-13.25-1.85V12.6z"/></svg>';
    }
    if (/android|pixel|galaxy/.test(n)) {
      return '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M17.6 9.48l1.84-3.18a.38.38 0 0 0-.66-.38l-1.87 3.23a11.3 11.3 0 0 0-8.94 0L6.1 5.92a.38.38 0 1 0-.66.38L7.28 9.48A10.2 10.2 0 0 0 2 18h20a10.2 10.2 0 0 0-4.4-8.52zM7 15.2a1.15 1.15 0 1 1 0-2.3 1.15 1.15 0 0 1 0 2.3zm10 0a1.15 1.15 0 1 1 0-2.3 1.15 1.15 0 0 1 0 2.3z"/></svg>';
    }
    return null;
  }

  private buildAvatar(parent: HTMLElement, p: Peer, editing: boolean) {
    const av = parent.createDiv({ cls: 'nimbus-av' + (editing ? ' editing' : '') });
    av.setCssProps({ '--nimbus-av-color': this.avatarColor(p.deviceId) });
    const glyph = av.createSpan({ cls: 'nimbus-av-glyph' });
    const svg = this.deviceSvg(p.device || '');
    if (svg) glyph.appendChild(sanitizeHTMLToDom(svg));
    else setIcon(glyph, 'monitor');
    av.setAttr('aria-label', this.displayName(p));
    return av;
  }

  setSaveState(state: 'idle' | 'saving' | 'saved') {
    this.saveState = state;
    window.clearTimeout(this.savedTimer);
    window.clearTimeout(this.savingTimer);
    if (state === 'saving') {
      this.savingVisible = false;
      this.renderBar();
      this.savingTimer = window.setTimeout(() => { this.savingVisible = true; this.renderBar(); }, 400);
      return;
    }
    this.savingVisible = false;
    this.renderBar();
    if (state === 'saved') {
      this.savedTimer = window.setTimeout(() => {
        this.saveState = 'idle';
        this.renderBar();
      }, 2500);
    }
  }

  private isMobile(): boolean {
    return Platform.isMobile;
  }

  refreshWidgets() {
    this.mountBar();
  }

  refreshStatus() {
    this.startRealtime();
    this.updateStatus();
  }

  async refreshStatusAsync() {
    this.reconnect();
    await this.engine.reconcile();
    await this.engine.syncPending();
    this.updateStatus();
  }

  private mountBar() {
    this.mountFab();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !this.settings.realtimeEnabled) {
      this.barEl?.remove(); this.barEl = undefined;
      this.closePopover();
      return;
    }
    if (!this.barEl || !view.contentEl.contains(this.barEl)) {
      this.barEl?.remove();
      this.barEl = view.contentEl.createDiv({ cls: 'nimbus-widget nimbus-anchored' });
      this.makeWidgetDraggable(this.barEl);
    }
    this.barEl.dataset.anchor = this.settings.widgetAnchor;
    if (this.isMobile()) this.barEl.addClass('is-mobile');
    this.renderBar();
  }

  private mountFab() {
    if (!this.settings.realtimeEnabled || !this.settings.fabEnabled) {
      this.fabEl?.remove(); this.fabEl = undefined; this.fabOpen = false;
      return;
    }
    if (!this.fabEl || !this.fabEl.isConnected) {
      this.fabEl?.remove();
      this.fabEl = activeDocument.body.createDiv({ cls: 'nimbus-fab-wrap' });
      this.lastFabSig = '';
      if (this.isMobile()) this.fabEl.addClass('is-mobile');
    }
    this.renderFab();
  }

  private makeDraggable(
    handle: HTMLElement,
    onStart: () => void,
    onMove: (clientX: number, clientY: number, grabDX: number, grabDY: number) => void,
    onEnd: (moved: boolean) => void,
  ) {
    handle.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try { handle.setPointerCapture(e.pointerId); } catch { void 0; }
      const rect = handle.getBoundingClientRect();
      const grabDX = e.clientX - rect.left;
      const grabDY = e.clientY - rect.top;
      let moved = false;
      const move = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6) return;
        if (!moved) { moved = true; onStart(); }
        ev.preventDefault();
        onMove(ev.clientX, ev.clientY, grabDX, grabDY);
      };
      const up = () => {
        activeDocument.removeEventListener('pointermove', move, true);
        activeDocument.removeEventListener('pointerup', up, true);
        activeDocument.removeEventListener('pointercancel', up, true);
        onEnd(moved);
        if (moved) {
          const swallow = (ce: MouseEvent) => { ce.stopPropagation(); ce.preventDefault(); handle.removeEventListener('click', swallow, true); };
          handle.addEventListener('click', swallow, true);
          window.setTimeout(() => handle.removeEventListener('click', swallow, true), 60);
        }
      };
      activeDocument.addEventListener('pointermove', move, true);
      activeDocument.addEventListener('pointerup', up, true);
      activeDocument.addEventListener('pointercancel', up, true);
    });
  }

  private anchorPoints(container: HTMLElement): Record<WidgetAnchor, { x: number; y: number }> {
    const r = container.getBoundingClientRect();
    const top = this.isMobile() ? 52 : 10;
    return {
      'top-right': { x: r.width - 14, y: top },
      'top-left': { x: 14, y: top },
      'top-center': { x: r.width / 2, y: top },
      'bottom-right': { x: r.width - 14, y: r.height - 22 },
      'bottom-left': { x: 14, y: r.height - 22 },
    };
  }

  private makeWidgetDraggable(el: HTMLElement) {
    const container = () => this.app.workspace.getActiveViewOfType(MarkdownView)?.contentEl;
    this.makeDraggable(
      el,
      () => { this.dragging = true; el.addClass('is-dragging'); this.showSnapPoints(); },
      (cx, cy, gx, gy) => {
        const c = container(); if (!c) return;
        const cr = c.getBoundingClientRect();
        el.setCssStyles({ left: `${cx - gx - cr.left}px` });
        el.setCssStyles({ top: `${cy - gy - cr.top}px` });
      },
      (moved) => {
        this.dragging = false;
        el.removeClass('is-dragging');
        this.hideSnapPoints();
        if (!moved) return;
        const c = container(); if (!c) { el.removeAttribute('style'); return; }
        const cr = c.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        const cx = rect.left - cr.left + rect.width / 2;
        const cy = rect.top - cr.top + rect.height / 2;
        const pts = this.anchorPoints(c);
        let best: WidgetAnchor = 'top-right';
        let bestD = Infinity;
        for (const [name, p] of Object.entries(pts) as [WidgetAnchor, { x: number; y: number }][]) {
          const d = Math.hypot(p.x - cx, p.y - cy);
          if (d < bestD) { bestD = d; best = name; }
        }
        el.removeAttribute('style');
        this.settings.widgetAnchor = best;
        el.dataset.anchor = best;
        void this.saveSettings();
      },
    );
  }

  private showSnapPoints() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    this.hideSnapPoints();
    const layer = view.contentEl.createDiv({ cls: 'nimbus-snap-layer' });
    for (const a of ['top-right', 'top-left', 'top-center', 'bottom-right', 'bottom-left'] as WidgetAnchor[]) {
      const dot = layer.createDiv({ cls: 'nimbus-snap nimbus-anchored' });
      dot.dataset.anchor = a;
      if (this.isMobile()) dot.addClass('is-mobile');
    }
    this.snapLayerEl = layer;
  }

  private hideSnapPoints() {
    this.snapLayerEl?.remove();
    this.snapLayerEl = undefined;
  }

  private fabRightEdge(): number {
    return this.isMobile() ? 14 : 18;
  }

  private fabFraction(containerHeight: number): number | null {
    const raw = this.settings.fabPos?.y;
    if (raw == null) return null;
    const frac = raw > 1 && containerHeight > 0 ? raw / containerHeight : raw;
    return Math.max(0, Math.min(frac, 1));
  }

  private fabTop(height: number, th: number): number {
    const frac = this.fabFraction(height);
    const min = this.isMobile() ? 52 : 8;
    const target = frac == null ? height - th - (this.isMobile() ? 76 : 22) : frac * height;
    return Math.max(min, Math.min(target, height - th - 8));
  }

  private positionFab(openDown: boolean) {
    const wrap = this.fabEl;
    if (!wrap) return;
    const height = window.innerHeight;
    const th = this.isMobile() ? 52 : 44;
    const top = this.fabTop(height, th);
    wrap.setCssProps({
      '--nimbus-fab-right': `${this.fabRightEdge()}px`,
      '--nimbus-fab-top': openDown ? `${top}px` : 'auto',
      '--nimbus-fab-bottom': openDown ? 'auto' : `${Math.max(0, height - (top + th))}px`,
    });
  }

  private displayName(p: Peer): string {
    return p.deviceId === this.selfId ? 'You' : (p.device || 'Device');
  }

  private attentionCount(): number {
    return this.progress.stuck.length + this.progress.conflicts;
  }

  private renderBar(force = false) {
    const bar = this.barEl;
    if (!bar) return;
    if (this.dragging && !force) return;
    const path = this.activePath;
    const holder = this.holderOf(path);
    const lockedByOther = !!this.blockingHolder(path);
    const busy = this.progress.phase === 'pulling' || this.progress.phase === 'reconciling';
    const sig = [
      this.peers.map((p) => p.deviceId + (p.editing === path ? '*' : '')).join(','),
      holder ? holder.deviceId : '',
      lockedByOther ? 'L' : '',
      this.saveState,
      this.savingVisible ? 'v' : '',
      busy ? this.progress.done + '/' + this.progress.total : '',
      this.progress.pending,
      this.attentionCount(),
      this.connection,
    ].join('|');
    if (!force && sig === this.lastBarSig) {
      bar.toggleClass('nimbus-locked-view', lockedByOther);
      return;
    }
    this.lastBarSig = sig;
    bar.empty();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    view?.contentEl.toggleClass('nimbus-readonly', lockedByOther);

    const shown = this.peers.slice(0, 3);
    const extra = this.peers.length - shown.length;
    if (this.peers.length) {
      const stack = bar.createDiv({ cls: 'nimbus-seg nimbus-avatars' });
      stack.setAttr('aria-label', 'People on this vault');
      for (const p of shown) this.buildAvatar(stack, p, !!(p.editing && p.editing === path));
      if (extra > 0) stack.createDiv({ cls: 'nimbus-av nimbus-av-more', text: `+${extra}` });
      stack.onClickEvent(() => this.togglePresencePopover(stack));
    }

    if (holder) {
      const chip = bar.createDiv({ cls: 'nimbus-seg nimbus-lock' });
      if (lockedByOther) {
        setIcon(chip.createSpan({ cls: 'nimbus-ic' }), 'lock');
        chip.createSpan({ text: holder.device.split(/\s+/)[0] || holder.device });
      } else {
        setIcon(chip.createSpan({ cls: 'nimbus-ic' }), 'lock-open');
        chip.createSpan({ text: 'You' });
      }
    }

    const attention = this.attentionCount();
    const retry = !busy && this.saveState === 'idle' && (this.progress.pending > 0 || attention > 0 || this.connection !== 'open');
    const seg = bar.createDiv({ cls: 'nimbus-seg nimbus-save' });
    if (busy) {
      seg.addClass('is-saving');
      setIcon(seg.createSpan({ cls: 'nimbus-ic nimbus-spin' }), 'loader-2');
      seg.createSpan({ text: this.progress.total ? `Syncing ${this.progress.done}/${this.progress.total}` : 'Syncing' });
    } else if (this.saveState === 'saving' && this.savingVisible) {
      seg.addClass('is-saving');
      setIcon(seg.createSpan({ cls: 'nimbus-ic nimbus-spin' }), 'loader-2');
      seg.createSpan({ text: 'Saving' });
    } else if (this.saveState === 'saved') {
      seg.addClass('is-saved');
      setIcon(seg.createSpan({ cls: 'nimbus-ic' }), 'check');
      seg.createSpan({ text: 'Saved' });
    } else if (retry) {
      seg.addClass('is-retry');
      setIcon(seg.createSpan({ cls: 'nimbus-ic' }), attention > 0 ? 'alert-triangle' : 'cloud-off');
      seg.createSpan({ text: attention > 0 ? 'Needs attention' : this.connectionLabel() ?? 'Syncing' });
    } else {
      seg.addClass('is-synced');
      setIcon(seg.createSpan({ cls: 'nimbus-ic' }), 'cloud-check');
      seg.createSpan({ text: 'Synced' });
    }
    if (retry) seg.onClickEvent(() => this.toggleSavePopover(seg));
  }

  private closePopover() {
    this.popoverEl?.remove();
    this.popoverEl = undefined;
  }

  private openPopover(anchor: HTMLElement, build: (el: HTMLElement) => void) {
    if (this.popoverEl?.dataset.anchor === anchor.className) { this.closePopover(); return; }
    this.closePopover();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    const pop = view.contentEl.createDiv({ cls: 'nimbus-popover' });
    pop.dataset.anchor = anchor.className;
    pop.dataset.pos = this.settings.widgetAnchor;
    build(pop);
    this.popoverEl = pop;
    const off = (e: MouseEvent) => {
      if (this.popoverEl && !this.popoverEl.contains(e.target as Node) && !anchor.contains(e.target as Node)) {
        this.closePopover();
        activeDocument.removeEventListener('mousedown', off, true);
      }
    };
    window.setTimeout(() => activeDocument.addEventListener('mousedown', off, true), 0);
  }

  private togglePresencePopover(anchor: HTMLElement) {
    this.openPopover(anchor, (pop) => {
      pop.addClass('nimbus-pop-presence');
      pop.createDiv({ cls: 'nimbus-pop-title', text: 'On this vault' });
      const path = this.activePath;
      for (const p of this.peers) {
        const row = pop.createDiv({ cls: 'nimbus-pop-row' });
        this.buildAvatar(row, p, !!(p.editing && p.editing === path));
        row.createSpan({ cls: 'nimbus-pop-name', text: this.displayName(p) });
        row.createSpan({ cls: 'nimbus-pop-meta', text: p.editing && p.editing === path ? 'editing' : 'viewing' });
      }
    });
  }

  private toggleSavePopover(anchor: HTMLElement) {
    this.openPopover(anchor, (pop) => {
      pop.addClass('nimbus-pop-save');
      const when = this.settings.lastSyncedAt
        ? new Date(this.settings.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'not yet';
      const title = this.connection === 'unauthorized'
        ? 'Signed out. Connect this device again to keep syncing.'
        : this.connection === 'connecting' ? 'Syncing. Your changes are saved on this device.'
        : this.connection !== 'open' ? 'Offline. Your changes upload when you are back online.'
        : `Last synced ${when}`;
      pop.createDiv({ cls: 'nimbus-pop-title', text: title });
      if (this.connection === 'unauthorized') {
        const open = pop.createEl('button', { cls: 'nimbus-pop-btn', text: 'Connect' });
        open.onClickEvent(() => { this.closePopover(); this.connect(); });
      } else if (this.connection !== 'open') {
        const again = pop.createEl('button', { cls: 'nimbus-pop-btn', text: 'Reconnect now' });
        again.onClickEvent(() => { this.closePopover(); this.realtime?.reconnectNow(); });
      }
      if (this.progress.pending) pop.createDiv({ cls: 'nimbus-pop-meta', text: `${this.progress.pending} change${this.progress.pending === 1 ? '' : 's'} waiting` });
      if (this.progress.conflicts) {
        const btn = pop.createEl('button', { cls: 'nimbus-pop-btn', text: `Resolve ${this.progress.conflicts} conflict${this.progress.conflicts === 1 ? '' : 's'}` });
        btn.onClickEvent(() => { this.closePopover(); this.openNextConflict(); });
      }
      for (const s of this.progress.stuck.slice(0, 5)) {
        const row = pop.createDiv({ cls: 'nimbus-pop-row' });
        row.createSpan({ cls: 'nimbus-pop-name', text: s.path.split('/').pop() ?? s.path });
        row.createSpan({ cls: 'nimbus-pop-meta', text: s.reason });
      }
      const btn = pop.createEl('button', { cls: 'nimbus-pop-btn', text: this.progress.stuck.length ? 'Fix sync errors' : 'Resync now' });
      btn.onClickEvent(() => {
        this.closePopover();
        void (this.progress.stuck.length ? this.engine.fixSyncErrors() : this.resync());
      });
    });
  }

  private static readonly FAB_PROGRESS: Partial<Record<FabAction, [string, string]>> = {
    resync: ['Syncing', 'Synced'],
    fixErrors: ['Fixing', 'Fixed'],
    dashboard: ['Opening', 'Opened'],
  };

  private async runFabAction(key: FabAction): Promise<boolean> {
    switch (key) {
      case 'resync': await this.resync(); return true;
      case 'fixErrors': return (await this.engine.fixSyncErrors()).fixed;
      case 'dashboard': this.openDashboard(); return true;
      default: return true;
    }
  }

  private renderFab(force = false) {
    const wrap = this.fabEl;
    if (!wrap) return;
    if (this.dragging && !force) return;
    const attention = this.attentionCount();
    const hasErrors = attention > 0;

    const frac = this.fabFraction(window.innerHeight) ?? 0.85;
    const openDown = frac < 0.5;
    this.positionFab(openDown);
    wrap.toggleClass('is-open', this.fabOpen);
    wrap.toggleClass('nimbus-open-down', this.fabOpen && openDown);

    const actions = Nimbus.FAB_ACTIONS.filter(a => a.key !== 'fixErrors' || attention > 0);
    const sig = [this.fabOpen ? 'o' : 'c', attention, hasErrors ? 'e' : '', openDown ? 'd' : '', actions.map(a => a.key).join(',')].join('|');
    if (!force && sig === this.lastFabSig) return;
    this.lastFabSig = sig;
    wrap.empty();

    if (this.fabOpen) {
      const menu = wrap.createDiv({ cls: 'nimbus-fab-menu' });
      for (const a of actions) {
        const it = menu.createDiv({ cls: 'nimbus-fab-item' });
        const ic = it.createDiv({ cls: 'nimbus-fab-item-ic' });
        setIcon(ic, a.icon);
        if (a.key === 'fixErrors' && attention > 0) ic.createSpan({ cls: 'nimbus-fab-count', text: String(attention) });
        const label = it.createSpan({ cls: 'nimbus-fab-item-label', text: a.label });
        it.onClickEvent(async () => {
          if (it.hasClass('is-working')) return;
          const prog = Nimbus.FAB_PROGRESS[a.key];
          it.addClass('is-working');
          ic.empty();
          setIcon(ic, 'loader-2');
          ic.addClass('nimbus-spin');
          if (prog) label.setText(prog[0]);
          const started = Date.now();
          let ok = false;
          try {
            ok = await this.runFabAction(a.key);
          } catch (e) {
            console.error('[Nimbus]', a.key, e);
          }
          const elapsed = Date.now() - started;
          if (elapsed < 650) await new Promise((r) => window.setTimeout(r, 650 - elapsed));
          if (!it.isConnected) return;
          ic.removeClass('nimbus-spin');
          ic.empty();
          setIcon(ic, ok ? 'check' : 'x');
          if (prog) label.setText(ok ? prog[1] : 'Still failing');
          window.setTimeout(() => {
            if (!it.isConnected) return;
            it.removeClass('is-working');
            ic.empty();
            setIcon(ic, a.icon);
            label.setText(a.label);
          }, 1400);
        });
      }
      Array.from(menu.children).forEach((c, i) => (c as HTMLElement).setCssProps({ '--nimbus-i': String(menu.children.length - 1 - i) }));
    }

    const trigger = wrap.createDiv({ cls: 'nimbus-fab' + (hasErrors ? ' has-errors' : '') });
    const ic = trigger.createDiv({ cls: 'nimbus-fab-ic' });
    setIcon(ic, this.fabOpen ? 'x' : (hasErrors ? 'alert-triangle' : 'refresh-cw'));
    if (hasErrors && !this.fabOpen) trigger.createSpan({ cls: 'nimbus-fab-badge', text: String(attention) });
    trigger.onClickEvent(() => { this.fabOpen = !this.fabOpen; this.renderFab(true); });
    this.makeFabDraggable(trigger, wrap);
  }

  private makeFabDraggable(trigger: HTMLElement, wrap: HTMLElement) {
    let triggerOff = 0;
    this.makeDraggable(
      trigger,
      () => {
        this.dragging = true;
        triggerOff = trigger.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
        wrap.addClass('is-dragging');
        wrap.setCssProps({ '--nimbus-fab-bottom': 'auto', '--nimbus-fab-right': `${this.fabRightEdge()}px` });
      },
      (_cx, cy, _gx, gy) => {
        const height = window.innerHeight;
        const top = cy - gy - triggerOff;
        wrap.setCssProps({ '--nimbus-fab-top': `${Math.max(0, Math.min(top, height - 44))}px` });
        const frac = Math.max(0, Math.min((top + triggerOff) / Math.max(height, 1), 1));
        wrap.toggleClass('nimbus-open-down', this.fabOpen && frac < 0.5);
      },
      (moved) => {
        this.dragging = false;
        wrap.removeClass('is-dragging');
        if (!moved) return;
        const rect = trigger.getBoundingClientRect();
        const frac = Math.max(0, Math.min(rect.top / Math.max(window.innerHeight, 1), 1));
        this.settings.fabPos = { x: 0, y: frac };
        void this.saveSettings();
        this.renderFab(true);
      },
    );
  }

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
    if (this.activePath) this.realtime?.send({ type: 'unlock', path: this.activePath });
    this.realtime?.stop();
    this.engine.stop();
    this.ymgr.stop();
    window.clearInterval(this.leaseTimer);
    window.clearInterval(this.lockSweep);
    window.clearTimeout(this.idleTimer);
    window.clearTimeout(this.savedTimer);
    window.clearTimeout(this.savingTimer);
    this.barEl?.remove();
    this.fabEl?.remove();
    this.hideSnapPoints();
    this.closePopover();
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

  private connectionLabel(): string | null {
    if (this.connection === 'open') return null;
    if (this.connection === 'unauthorized') return 'Signed out';
    if (this.connection === 'connecting') return 'Syncing';
    return 'Offline';
  }

  private statusLine(): { icon: string; label: string; detail: string; spin?: boolean } {
    const p = this.progress;
    const s = this.settings;
    if (!s.realtimeEnabled || !s.realtimeToken) return { icon: 'cloud-off', label: 'Signed out', detail: 'Nimbus: open settings to connect this device' };
    if (this.connection === 'unauthorized') return { icon: 'log-out', label: 'Signed out', detail: 'Nimbus: open settings to connect this device again' };
    if (this.vaultMismatch) return { icon: 'alert-triangle', label: 'Needs attention', detail: 'Nimbus: this account is linked to a different vault' };
    if (this.rejectedReason()) return { icon: 'alert-triangle', label: 'Needs attention', detail: `Nimbus: ${this.rejectedReason()}` };
    if (this.connection === 'closed') return { icon: 'cloud-off', label: 'Offline', detail: 'Nimbus: changes upload when you are back online' };
    if (this.connection === 'connecting') return { icon: 'refresh-cw', label: 'Syncing', detail: 'Nimbus: connecting', spin: true };
    const attention = this.attentionCount();
    if (attention) return { icon: 'alert-triangle', label: 'Needs attention', detail: `Nimbus: ${attention} item${attention === 1 ? '' : 's'} need${attention === 1 ? 's' : ''} you` };
    if (!s.onboarded) return { icon: 'alert-triangle', label: 'Needs attention', detail: 'Nimbus: finish setup to start syncing' };
    if (p.phase === 'pulling' || p.phase === 'reconciling') return { icon: 'refresh-cw', label: 'Syncing', detail: p.total ? `Nimbus: ${p.done} of ${p.total}` : 'Nimbus: syncing', spin: true };
    if (p.pending) return { icon: 'refresh-cw', label: 'Syncing', detail: `Nimbus: ${p.pending} change${p.pending === 1 ? '' : 's'} waiting`, spin: true };
    return { icon: 'cloud-check', label: 'Synced', detail: 'Nimbus: synced' };
  }

  updateStatus() {
    if (!this.statusEl) return;
    const line = this.statusLine();
    const sig = `${line.icon}|${line.label}|${line.detail}`;
    if (this.statusEl.dataset.sig !== sig) {
      this.statusEl.dataset.sig = sig;
      this.statusEl.empty();
      setIcon(this.statusEl.createSpan({ cls: 'nimbus-ic' + (line.spin ? ' nimbus-spin' : '') }), line.icon);
      this.statusEl.createSpan({ text: line.label });
      this.statusEl.setAttr('aria-label', line.detail);
      this.statusEl.setAttr('data-tooltip-position', 'top');
      this.statusEl.dataset.tone = line.label === 'Needs attention' ? 'warn' : line.label === 'Synced' ? 'ok' : 'muted';
    }
    this.renderBar();
    this.renderFab();
    this.settingsTab?.renderLive();
  }

  async loadSettings() {
    const raw: unknown = await this.loadData();
    const saved = raw as Persisted | null;
    const known: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(saved?.settings ?? {}) as [string, unknown][]) if (k in DEFAULT_SETTINGS) known[k] = v;
    this.settings = { ...DEFAULT_SETTINGS, ...(known as Partial<NeoSettings>) };
    this.settings.realtimeUrl = this.settings.realtimeUrl.replace("//mcp-obsidian.heyswapnil.in/", "//nimbus.heyswapnil.in/");
    if (saved?.settings?.fabEnabled === undefined) this.settings.fabEnabled = Platform.isMobile;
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
      pendingOps: s?.pendingOps ?? {},
      pendingRenames: s?.pendingRenames ?? {},
      noteIds: s?.noteIds ?? {},
      baseHashes: s?.baseHashes ?? {},
      snapshot: s?.snapshot ?? {},
    } satisfies Persisted);
  }
}
