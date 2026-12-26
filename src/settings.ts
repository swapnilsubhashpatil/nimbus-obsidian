import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem, SettingGroup, SettingPage, setIcon } from 'obsidian';
import type Nimbus from './main';
import type { CloudBackup } from './sync/api';
import type { BackupInfo } from './backup';
import type { WidgetAnchor } from './types';
import { isExcluded } from './exclude';
import { renderFolderTree } from './folderTree';
import { RestoreModal, RestoreSource } from './restore';
import { describe } from './sync/errors';
import { otherSyncWarning } from './device';
import { ManualBackups, ago, dayTime, formatBytes, manualText, plural } from './format';
import { SpotlightTour } from './tour';
import { ANCHORS, deviceTile, tile } from './widgets';
import { WhatsNewModal } from './whatsNew';

const PAGE_SIZE = 7;

function makePage(title: string, render: (el: HTMLElement) => void, onHide: () => void): SettingPage {
  const Page = class extends SettingPage {
    display() {
      this.containerEl.empty();
      this.containerEl.addClass('nimbus-settings');
      render(this.containerEl);
    }
    hide() {
      super.hide();
      onHide();
    }
  };
  const page = new Page();
  page.title = title;
  return page;
}

function note(group: SettingGroup, text: string): void {
  group.listEl.createDiv({ cls: 'nimbus-note', text });
}

function pagedRows<T>(group: SettingGroup, items: T[], draw: (setting: Setting, item: T) => void): void {
  const pages = Math.ceil(items.length / PAGE_SIZE);
  const show = (page: number) => {
    group.listEl.empty();
    for (const item of items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) group.addSetting((s) => draw(s, item));
    if (pages < 2) return;
    const foot = group.listEl.createDiv({ cls: 'nimbus-pager' });
    foot.createSpan({ text: `Page ${page + 1} of ${pages}` });
    const step = (icon: string, label: string, to: number) => {
      const b = foot.createEl('button', { cls: 'nimbus-pager-btn', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.disabled = to < 0 || to >= pages;
      b.onclick = () => show(to);
    };
    step('nimbus-left', 'Newer backups', page - 1);
    step('nimbus-right', 'Older backups', page + 1);
  };
  show(0);
}

function cloudWhen(b: CloudBackup): string {
  if (b.takenAt) return dayTime(b.takenAt);
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(b.date) ? `${b.date}T12:00:00` : b.date);
  return Number.isNaN(d.getTime()) ? b.date : d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

export class NeoSettingsTab extends PluginSettingTab {
  private liveEl?: HTMLElement;
  private liveSig = '';
  private devices?: SettingGroup;
  private devicesSig = '';
  private gateSig: string | null = null;
  private liveTimer?: number;
  private running: string | null = null;
  private openPage?: SettingPage;
  private tour?: SpotlightTour;

  constructor(app: App, private plugin: Nimbus) { super(app, plugin); }

  hide() {
    window.clearInterval(this.liveTimer);
    this.tour?.stop();
    this.liveEl = undefined;
    this.devices = undefined;
    this.openPage = undefined;
  }

  startTour() {
    if (!this.containerEl.isConnected || this.openPage || this.tour?.active) return;
    const row = (name: string) => () => Array.from(this.containerEl.querySelectorAll<HTMLElement>('.setting-item')).find((el) => el.querySelector('.setting-item-name')?.textContent === name) ?? null;
    this.tour = new SpotlightTour(this.containerEl.ownerDocument, [
      { target: () => this.liveEl?.isConnected ? this.liveEl : null, title: 'Your account', body: 'See if your notes are synced. If something needs you, the button to fix it shows here.' },
      { target: row('Sync'), title: 'Sync', body: 'Choose if images and other files sync, and which folders stay on this device only.' },
      { target: row('Backups'), title: 'Backups', body: 'Nimbus backs up your notes every day. You can also make a backup yourself, or bring back an older note.' },
      { target: row('Devices'), title: 'Devices', body: 'Name this device and see which others are online.' },
      { target: row('Appearance'), title: 'Appearance', body: 'Show, hide or move the status bar and the floating button.' },
    ], () => {
      this.plugin.settings.tourDone = true;
      void this.plugin.saveSettings();
    });
    this.tour.start();
  }

  private gate(): string | null {
    const s = this.plugin.settings;
    if (!s.realtimeEnabled || !s.realtimeToken) return 'Connect this device to use these settings.';
    if (this.plugin.connectionState() === 'unauthorized') return 'Connect this device again to use these settings.';
    if (this.plugin.isVaultMismatch()) return 'Choose which vault to use first.';
    return null;
  }

  private async act(key: string, fn: () => Promise<unknown>) {
    if (this.running) return;
    this.running = key;
    this.renderLive();
    try {
      await fn();
    } catch (e) {
      new Notice(`Nimbus: ${describe(e)}`);
    } finally {
      this.running = null;
      this.renderLive();
    }
  }

  renderLive() {
    if (this.gate() !== this.gateSig) {
      this.gateSig = this.gate();
      this.update();
      this.openPage?.display();
    }
    this.renderAccount();
    this.renderDevices();
  }

  private renderAccount() {
    const el = this.liveEl;
    if (!el?.isConnected) return;
    const plugin = this.plugin;
    const s = plugin.settings;
    const conn = plugin.connectionState();
    const prog = plugin.syncProgress();
    const st = plugin.status();
    const connected = !!(s.realtimeEnabled && s.realtimeToken);
    const mismatch = plugin.isVaultMismatch();
    const rejected = plugin.rejectedReason();
    const warning = otherSyncWarning(plugin.syncToolsInUse());
    const a = s.account;
    const online = plugin.onlinePeers().length;
    const title = connected ? st.label : 'Connect this device';
    const desc = !connected ? 'Select Connect, sign in, then select Connect Obsidian. Your notes stay as they are.'
      : st.tone === 'ok' ? `Last synced ${ago(s.lastSyncedAt)}. ${plural(online, 'device')} online.`
      : st.total ? `${st.done} of ${st.total} done. ${st.detail}`
      : st.detail;
    const sig = [title, desc, st.tone, s.onboarded, mismatch, prog.conflicts, prog.stuck.map((x) => x.path + x.reason).join(),
      this.running, a ? `${a.name}${a.email}${a.planName}` : '', warning, rejected].join('|');
    if (sig === this.liveSig) return;
    this.liveSig = sig;
    el.empty();

    if (connected && a && (a.email || a.name)) {
      const who = el.createDiv({ cls: 'nimbus-who' });
      who.createSpan({ cls: 'nimbus-who-mark', text: (a.name || a.email).trim().charAt(0).toUpperCase() });
      const id = who.createDiv({ cls: 'nimbus-pop-text' });
      id.createDiv({ cls: 'nimbus-who-name nimbus-ellipsis', text: a.name || a.email });
      if (a.name && a.email) id.createDiv({ cls: 'nimbus-row-desc nimbus-ellipsis', text: a.email });
      if (a.planName) who.createSpan({ cls: 'nimbus-chip', text: `${a.planName} plan` });
    }

    const state = el.createDiv({ cls: 'nimbus-state' });
    tile(state, st.icon, st.tone, st.spin);
    const text = state.createDiv({ cls: 'nimbus-pop-text' });
    text.createDiv({ cls: 'nimbus-pop-name', text: title });
    text.createDiv({ cls: 'nimbus-row-desc', text: desc });
    const actions = state.createDiv({ cls: 'nimbus-actions' });

    for (const x of prog.stuck.slice(0, 5)) {
      const row = el.createDiv({ cls: 'nimbus-pop-issue' });
      row.createDiv({ cls: 'nimbus-ellipsis', text: x.path });
      row.createDiv({ cls: 'nimbus-row-desc', text: x.reason });
    }
    if (prog.stuck.length > 5) el.createDiv({ cls: 'nimbus-row-desc', text: `And ${prog.stuck.length - 5} more.` });
    if (warning) {
      const w = el.createDiv({ cls: 'nimbus-warnline' });
      setIcon(w.createSpan({ cls: 'nimbus-ic' }), 'nimbus-warning');
      w.createSpan({ text: warning });
    }

    const button = (label: string, key: string | null, onClick: () => void, cls = '') => {
      const b = actions.createEl('button', { cls });
      if (key && this.running === key) setIcon(b.createSpan({ cls: 'nimbus-ic nimbus-spin' }), 'nimbus-spinner');
      b.createSpan({ text: label });
      b.disabled = !!this.running;
      b.onclick = onClick;
    };
    if (!connected || conn === 'unauthorized') {
      button('Connect', null, () => plugin.connect(), 'mod-cta');
      return;
    }
    if (mismatch) button('Use this vault', null, () => void plugin.replaceVault(), 'mod-cta');
    else if (rejected) button('Manage devices', null, () => plugin.openDashboard('/dashboard/devices'), 'mod-cta');
    else if (!s.onboarded) button('Finish setup', null, () => plugin.openOnboarding(), 'mod-cta');
    else if (prog.conflicts) button(`Resolve ${plural(prog.conflicts, 'conflict')}`, null, () => plugin.resolveConflicts(), 'mod-cta');
    else if (prog.stuck.length) button('Fix sync errors', 'fix', () => void this.act('fix', () => plugin.engine.fixSyncErrors()), 'mod-cta');
    else button('Sync now', 'sync', () => void this.act('sync', () => plugin.syncNow()));
    button('Disconnect', null, () => plugin.confirmDisconnect(), 'nimbus-quiet');
  }

  private renderDevices() {
    const list = this.devices?.listEl;
    if (!this.devices || !list) return;
    const { plugin } = this;
    const self = plugin.selfDeviceId();
    const peers = plugin.connectionState() === 'open' ? plugin.onlinePeers() : [];
    const sig = peers.map((p) => `${p.deviceId}:${p.device}:${p.editing ?? ''}`).join() || 'none';
    if (sig === this.devicesSig) return;
    this.devicesSig = sig;
    list.empty();
    if (!peers.length) {
      note(this.devices, 'Your devices show here when this one is online.');
      return;
    }
    const sorted = [...peers].sort((a, b) => Number(b.deviceId === self) - Number(a.deviceId === self) || a.device.localeCompare(b.device));
    for (const p of sorted) {
      const row = list.createDiv({ cls: 'nimbus-device-row' });
      deviceTile(row, p);
      const text = row.createDiv({ cls: 'nimbus-pop-text' });
      text.createDiv({ cls: 'nimbus-ellipsis', text: p.device || 'Device' });
      const what = p.editing ? `Editing ${p.editing.split('/').pop()?.replace(/\.md$/, '') ?? p.editing}` : 'Online';
      text.createDiv({ cls: 'nimbus-row-desc nimbus-ellipsis', text: p.deviceId === self ? `This device. ${what}` : what });
    }
  }

  private group(parent: HTMLElement, heading = ''): SettingGroup {
    const g = new SettingGroup(parent);
    if (heading) g.setHeading(heading);
    return g;
  }

  private buildDevices = (body: HTMLElement) => {
    const { plugin } = this;
    const s = plugin.settings;
    this.group(body)
      .addSetting((row) => row
        .setName('Device name')
        .setDesc('The name your other devices see.')
        .addText((t) => {
          t.setPlaceholder(plugin.deviceName()).setValue(s.deviceName);
          t.inputEl.addEventListener('change', () => {
            const v = t.getValue().trim();
            if (v !== s.deviceName) void plugin.renameDevice(v);
          });
        }))
      .addSetting((row) => row
        .setName('All your devices')
        .setDesc('Rename a device or sign it out.')
        .addButton((b) => b.setButtonText('Manage devices').onClick(() => plugin.openDashboard('/dashboard/devices'))));
    this.devices = this.group(body, 'Online now');
    this.devicesSig = '';
    this.renderDevices();
  };

  private buildSync = (body: HTMLElement, rerender: () => void) => {
    const { plugin } = this;
    const s = plugin.settings;
    const mb = s.account?.attachmentMb;
    const main = this.group(body).addSetting((row) => row
      .setName('Images and other files')
      .setDesc(`Sync images, PDFs and attachments${mb ? ` up to ${mb} MB each` : ''}.`)
      .addToggle((t) => t.setValue(s.syncAttachments).onChange(async (v) => {
        s.syncAttachments = v;
        await plugin.saveSettings();
      })));
    main.addSetting((row) => {
      row.setName('Obsidian settings');
      if (s.account?.settingsSync === false) {
        row.setDesc('Keep the same theme, hotkeys and plugins on every device. Part of the Plus and Pro plans.')
          .addButton((b) => b.setButtonText('Request Plus').onClick(() => plugin.openDashboard('/dashboard/profile')));
        return;
      }
      row.setDesc(plugin.settingsSyncNote || 'Keep the same theme, hotkeys and list of plugins on every device.')
        .addToggle((t) => t.setValue(s.settingsSync).onChange(async (v) => {
          s.settingsSync = v;
          plugin.settingsSyncNote = '';
          await plugin.saveSettings();
          if (v) await plugin.runSettingsSync(true);
          rerender();
        }));
    });
    const folders = this.group(body, 'Folders');
    folders.listEl.createDiv({ cls: 'nimbus-note', text: 'Untick a folder to keep it on this device only. Nothing is deleted.' });
    renderFolderTree(folders.listEl.createDiv(), this.app, s.excludeFolders, (p) => isExcluded(p, this.app.vault.configDir, s.excludePaths), (ex) => {
      s.excludeFolders = ex;
      void plugin.saveSettings();
    });
  };

  private buildBackups = (body: HTMLElement) => {
    const { plugin } = this;
    const gate = this.gate();
    const days = plugin.settings.account?.backupDays;
    const daily = `Nimbus also does this every day${days ? ` and keeps each backup for ${days} days` : ''}.`;
    let manual: ManualBackups | undefined;
    let now: Setting;
    const top = this.group(body).addSetting((row) => { now = row.setName('Back up your notes'); });
    const describeNow = (result = '', failed = false) => now.setDesc([result || (gate ?? daily), gate || (failed && manual?.left !== 0) ? '' : manualText(manual)].filter(Boolean).join(' '));
    describeNow();

    const cloud = this.group(body, 'Your backups');
    const load = async () => {
      if (gate) return note(cloud, gate);
      if (!cloud.listEl.childElementCount) note(cloud, 'Loading backups');
      const res = await plugin.engine.api.backups().catch(() => null);
      if (!cloud.listEl.isConnected) return;
      cloud.listEl.empty();
      if (!res) {
        cloud.addSetting((row) => row.setName('Backups could not load').setDesc('Check your connection and try again.')
          .addButton((b) => b.setButtonText('Try again').onClick(() => { cloud.listEl.empty(); void load(); })));
        return;
      }
      manual = res.manual;
      if (!res.backups.length) return note(cloud, 'No backups yet. Nimbus makes the first one tonight, or you can make one now.');
      pagedRows(cloud, res.backups, (row, b) => row
        .setName(cloudWhen(b))
        .setDesc(`${b.source === 'manual' ? 'Made by you' : 'Daily'}, ${plural(b.notes, 'note')}, ${formatBytes(b.bytes)}`)
        .addButton((btn) => btn.setButtonText('Restore').onClick(() => this.restore(this.cloudSource(b)))));
    };

    now!.addButton((b) => {
      b.setButtonText('Back up now').setCta();
      const ready = () => b.setButtonText('Back up now').setDisabled(!!gate || manual?.left === 0);
      ready();
      b.onClick(async () => {
        b.setButtonText('Backing up').setDisabled(true);
        const res = await plugin.backUpNow().catch((e) => ({ ok: false, message: describe(e), manual: undefined }));
        if (res.manual) manual = res.manual;
        top.listEl.toggleClass('nimbus-result-error', !res.ok);
        if (res.ok) await load();
        describeNow(res.message, !res.ok);
        ready();
      });
      void load().then(() => { describeNow(); ready(); });
    });

    const local = this.group(body, 'Saved on this device');
    const loadLocal = async () => {
      const list = await plugin.backups.list();
      local.listEl.empty();
      if (!list.length) return note(local, 'No copies yet. Nimbus saves one each day you open Obsidian, so you can restore without internet.');
      pagedRows(local, list, (row, b) => row
        .setName(dayTime(b.createdAt))
        .setDesc(`${b.daily ? 'Daily' : 'Saved before a restore'}, ${formatBytes(b.bytes)}`)
        .addButton((btn) => btn.setButtonText('Restore').onClick(() => this.restore(this.localSource(b), () => void loadLocal()))));
    };
    void loadLocal();
  };

  private restore(source: RestoreSource, onDone?: () => void) {
    new RestoreModal(this.app, source, onDone).open();
  }

  private cloudSource(b: CloudBackup): RestoreSource {
    const { engine, backups } = this.plugin;
    return {
      title: `Restore from ${cloudWhen(b)}`,
      empty: 'This backup has no notes.',
      load: async () => (await engine.api.backupNotes(b.id))?.map((n) => ({ path: n.path, tag: formatBytes(n.size) })) ?? null,
      restore: async (paths) => {
        await backups.saveBefore();
        const res = await engine.api.restoreBackup(b.id, paths);
        if ('error' in res) throw new Error(res.error);
        return res.restored;
      },
    };
  }

  private localSource(b: BackupInfo): RestoreSource {
    const { backups } = this.plugin;
    let items: { path: string; state: 'missing' | 'changed'; content: string }[] = [];
    return {
      title: `Restore from ${dayTime(b.createdAt)}`,
      empty: 'Your notes already match this backup. There is nothing to restore.',
      load: async () => {
        const diff = await backups.diff(b.name);
        items = diff ?? [];
        return diff && items.map((i) => ({ path: i.path, tag: i.state === 'missing' ? 'Deleted since' : 'Changed since', warn: i.state === 'missing' }));
      },
      restore: (paths) => {
        const wanted = new Set(paths);
        return backups.restore(items.filter((i) => wanted.has(i.path)));
      },
    };
  }

  private buildAppearance = (body: HTMLElement, rerender: () => void) => {
    const { plugin } = this;
    const s = plugin.settings;
    const save = async (redraw = false) => {
      plugin.mountBar();
      if (redraw) rerender();
      await plugin.saveSettings();
    };
    const bar = this.group(body, 'Status bar').addSetting((row) => row
      .setName('Show in notes')
      .setDesc('See if your edits are saved and which devices are online.')
      .addToggle((t) => t.setValue(s.barEnabled).onChange((v) => { s.barEnabled = v; void save(true); })));
    if (s.barEnabled) {
      bar.addSetting((row) => row
        .setName('Position')
        .setDesc('You can also drag it in a note.')
        .addDropdown((d) => d.addOptions(ANCHORS).setValue(s.widgetAnchor).onChange((v) => { s.widgetAnchor = v as WidgetAnchor; void save(); })));
      bar.addSetting((row) => row
        .setName('Icons only')
        .setDesc('Hide the text to take less space.')
        .addToggle((t) => t.setValue(s.barCompact).onChange((v) => { s.barCompact = v; void save(); })));
    }
    const fab = this.group(body, 'Floating button').addSetting((row) => row
      .setName('Show floating button')
      .setDesc('Sync, back up and open your dashboard from anywhere in Obsidian.')
      .addToggle((t) => t.setValue(s.fabEnabled).onChange((v) => { s.fabEnabled = v; void save(true); })));
    if (s.fabEnabled) {
      fab.addSetting((row) => row
        .setName('Side')
        .setDesc('You can also drag it up, down or across.')
        .addDropdown((d) => d.addOptions({ right: 'Right', left: 'Left' }).setValue(s.fabSide).onChange((v) => { s.fabSide = v as 'left' | 'right'; void save(); })));
    }
    if (!s.barEnabled && !s.fabEnabled) return;
    this.group(body).addSetting((row) => row
      .setName('Reset positions')
      .setDesc('Move the status bar and the floating button back to where they started.')
      .addButton((b) => b.setButtonText('Reset').onClick(() => {
        s.widgetAnchor = 'top-right';
        s.fabSide = 'right';
        s.fabPos = null;
        void save(true);
      })));
  };

  private summaries() {
    const s = this.plugin.settings;
    const online = this.plugin.connectionState() === 'open' ? this.plugin.onlinePeers().length : 0;
    const off = s.excludeFolders.length;
    return {
      sync: off ? `${plural(off, 'folder')} off` : 'All folders',
      backups: 'Daily',
      devices: online ? `${online} online` : '',
    };
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const page = (name: string, desc: string, value: () => string, gated: boolean, build: (body: HTMLElement, rerender: () => void) => void) => ({
      type: 'page' as const,
      name,
      desc,
      displayValue: value,
      page: () => {
        const p: SettingPage = makePage(name, (el) => {
          this.openPage = p;
          this.gateSig = this.gate();
          const reason = gated ? this.gate() : null;
          if (reason) el.createDiv({ cls: 'nimbus-gate', text: reason });
          const body = el.createDiv({ cls: reason ? 'nimbus-off' : '' });
          if (reason) body.setAttr('inert', '');
          build(body, () => p.display());
        }, () => {
          this.devices = undefined;
          if (this.openPage === p) this.openPage = undefined;
        });
        return p;
      },
    });
    const sum = () => this.summaries();
    return [
      { type: 'group', cls: 'nimbus-account-group', items: [
        { name: 'Account', desc: 'Sync status and account.', aliases: ['connect', 'disconnect', 'reconnect', 'sync now'], render: (setting) => {
          const host = setting.settingEl;
          host.empty();
          host.className = 'nimbus-account';
          this.liveEl = host;
          this.liveSig = '';
          this.gateSig = this.gate();
          window.setTimeout(() => this.renderAccount(), 0);
          window.clearInterval(this.liveTimer);
          this.liveTimer = window.setInterval(() => this.renderLive(), 20000);
          this.maybeTour();
          return () => { window.clearInterval(this.liveTimer); this.liveEl = undefined; };
        } },
      ] },
      { type: 'group', items: [
        page('Sync', 'Choose what syncs on this device.', () => sum().sync, true, this.buildSync),
        page('Backups', 'Back up now, or bring back an older note.', () => sum().backups, false, this.buildBackups),
        page('Devices', 'Name this device and see who is online.', () => sum().devices, true, this.buildDevices),
        page('Appearance', 'Status bar and floating button.', () => '', false, this.buildAppearance),
      ] },
      { type: 'group', items: [
        { name: 'Help', desc: `Nimbus ${this.plugin.manifest.version}`, aliases: ['tour', 'guide', "what's new"], render: (setting) => {
          setting
            .addButton((b) => b.setButtonText('Take the tour').onClick(() => this.startTour()))
            .addButton((b) => b.setButtonText("What's new").onClick(() => new WhatsNewModal(this.app, this.plugin.manifest.version, '').open()));
        } },
      ] },
    ];
  }

  private maybeTour() {
    const s = this.plugin.settings;
    if (s.tourDone || this.gate() || this.plugin.connectionState() !== 'open' || !s.onboarded) return;
    window.setTimeout(() => { if (!s.tourDone) this.startTour(); }, 400);
  }
}
