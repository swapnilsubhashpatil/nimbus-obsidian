import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem, SettingPage, requireApiVersion, setIcon } from 'obsidian';
import type Nimbus from './main';
import { isExcluded } from './exclude';
import { renderFolderTree } from './folderTree';
import { renderBackupList } from './backup';
import { renderCloudBackups } from './cloudBackups';
import { describe } from './sync/errors';
import { otherSyncWarning } from './device';
import { ago } from './format';
import { SpotlightTour } from './tour';
import { WhatsNewModal } from './whatsNew';

type Build = (body: HTMLElement) => void;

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

type Tone = 'off' | 'ok' | 'busy' | 'warn' | 'offline' | 'error';

const TONE_ICON: Record<Tone, string> = {
  off: 'cloud',
  ok: 'cloud-check',
  busy: 'refresh-cw',
  warn: 'alert-triangle',
  offline: 'wifi-off',
  error: 'log-out',
};

export class NeoSettingsTab extends PluginSettingTab {
  private liveEl?: HTMLElement;
  private liveSig = '';
  private devicesEl?: HTMLElement;
  private devicesSig = '';
  private gateSig: string | null = null;
  private liveTimer?: number;
  private running: string | null = null;
  private backupListEl?: HTMLElement;
  private sections: Record<string, HTMLElement> = {};
  private tour?: SpotlightTour;

  constructor(app: App, private plugin: Nimbus) { super(app, plugin); }

  hide() {
    window.clearInterval(this.liveTimer);
    this.tour?.stop();
    this.liveEl = undefined;
    this.devicesEl = undefined;
  }

  startTour() {
    if (!this.containerEl.isConnected || this.tour?.active) return;
    const titles: Record<string, string> = { devices: 'Devices', sync: 'What syncs', backups: 'Backups', appearance: 'Appearance' };
    const byName = (name: string) => Array.from(this.containerEl.querySelectorAll<HTMLElement>('.setting-item')).find((el) => el.querySelector('.setting-item-name')?.textContent === name) ?? null;
    const at = (key: string) => () => this.sections[key]?.isConnected ? this.sections[key] : titles[key] ? byName(titles[key]) : null;
    this.tour = new SpotlightTour([
      { target: at('account'), title: 'Your account', body: 'Shows if this device is synced, which account it uses, and what to do when something needs you.' },
      { target: at('devices'), title: 'Devices', body: 'Devices online right now. Rename or sign out devices from the dashboard.' },
      { target: at('sync'), title: 'What syncs', body: 'Choose if attachments sync, and untick a folder to keep it on this device only.' },
      { target: at('backups'), title: 'Backups', body: 'Bring back notes from a cloud backup or from a copy saved on this device.' },
      { target: at('appearance'), title: 'Appearance', body: 'Turn the floating button on or off. Drag it or the status pill to move them.' },
    ], () => {
      this.plugin.settings.tourDone = true;
      void this.plugin.saveSettings();
    });
    this.tour.start();
  }

  private gate(): string | null {
    const s = this.plugin.settings;
    if (!s.realtimeEnabled || !s.realtimeToken) return 'Connect this device to change these settings.';
    if (this.plugin.connectionState() === 'unauthorized') return 'Connect this device again to change these settings.';
    if (this.plugin.isVaultMismatch()) return 'Choose which vault to keep first.';
    return null;
  }

  private renderBackups() {
    if (this.backupListEl?.isConnected) renderBackupList(this.backupListEl, this.plugin.backups, this.app, () => this.renderBackups());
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

  private readonly paged = requireApiVersion('1.13.0');

  renderLive() {
    if (this.gate() !== this.gateSig) {
      this.gateSig = this.gate();
      if (this.paged) this.update();
      else if (this.liveEl?.isConnected) {
        this.display();
        return;
      }
    }
    if (this.liveEl?.isConnected) this.renderAccount();
    this.renderDevices();
  }

  private startTimer() {
    window.clearInterval(this.liveTimer);
    this.liveTimer = window.setInterval(() => this.renderLive(), 20000);
  }

  private renderAccount() {
    const el = this.liveEl;
    if (!el) return;
    const plugin = this.plugin;
    const s = plugin.settings;
    const conn = plugin.connectionState();
    const prog = plugin.syncProgress();
    const configured = !!(s.realtimeEnabled && s.realtimeToken);
    const mismatch = plugin.isVaultMismatch();
    const rejected = plugin.rejectedReason();
    const busy = prog.phase === 'pulling' || prog.phase === 'reconciling' || prog.phase === 'pushing' || conn === 'connecting';
    const attention = prog.stuck.length + prog.conflicts;
    const tone: Tone = !configured ? 'off'
      : conn === 'unauthorized' ? 'error'
      : mismatch || rejected ? 'warn'
      : conn === 'closed' ? 'offline'
      : busy ? 'busy'
      : attention || !s.onboarded ? 'warn'
      : 'ok';
    const warning = otherSyncWarning(plugin.syncToolsInUse());
    const a = s.account;
    const sig = [tone, s.onboarded, mismatch, prog.done, prog.total, prog.pending, prog.conflicts,
      prog.stuck.map((x) => x.path + x.reason).join(','), plugin.peerCount(), ago(s.lastSyncedAt),
      this.running, a ? `${a.name}${a.email}${a.planName}` : '', warning, plugin.isSignedOutFromDashboard(), rejected].join('|');
    if (sig === this.liveSig) return;
    this.liveSig = sig;
    el.empty();
    el.dataset.tone = tone;

    const title: Record<Tone, string> = {
      off: 'Connect this device',
      ok: 'Synced',
      busy: 'Syncing',
      warn: 'Needs attention',
      offline: 'Offline',
      error: 'Signed out',
    };
    const desc = !configured ? 'Open your Nimbus dashboard and press Connect Obsidian. Nimbus sets up the rest.'
      : tone === 'error' ? (plugin.isSignedOutFromDashboard() ? 'This device was signed out from the dashboard.' : 'This device is signed out. Connect it again to keep syncing.')
      : mismatch ? 'This account is linked to a different vault. Replace it with this vault, or cancel.'
      : rejected ? rejected
      : tone === 'offline' ? 'Changes stay on this device and upload when the connection returns.'
      : tone === 'busy' ? (prog.total ? `${prog.done} of ${prog.total} done. You can keep working.` : 'You can keep working while this finishes.')
      : !s.onboarded ? 'Finish setup to start syncing this vault.'
      : attention ? `${attention} item${attention === 1 ? '' : 's'} could not sync.`
      : `${plugin.peerCount()} device${plugin.peerCount() === 1 ? '' : 's'} online. Last synced ${ago(s.lastSyncedAt)}.`;

    const top = el.createDiv({ cls: 'nimbus-live-top' });
    setIcon(top.createSpan({ cls: 'nimbus-live-icon' + (tone === 'busy' ? ' nimbus-spin' : '') }), TONE_ICON[tone]);
    const text = top.createDiv({ cls: 'nimbus-live-text' });
    text.createDiv({ cls: 'nimbus-live-title', text: title[tone] });
    text.createDiv({ cls: 'nimbus-live-desc', text: desc });

    if (configured && a && (a.email || a.name)) {
      const who = el.createDiv({ cls: 'nimbus-account-who' });
      who.createSpan({ cls: 'nimbus-account-avatar', text: (a.name || a.email).trim().charAt(0).toUpperCase() });
      const id = who.createDiv({ cls: 'nimbus-account-id' });
      id.createDiv({ cls: 'nimbus-account-name', text: a.name || a.email });
      if (a.name && a.email) id.createDiv({ cls: 'nimbus-live-desc', text: a.email });
      if (a.planName) who.createSpan({ cls: 'nimbus-account-plan', text: a.planName });
    }

    if (prog.stuck.length) {
      const list = el.createDiv({ cls: 'nimbus-live-issues' });
      for (const x of prog.stuck.slice(0, 5)) {
        const row = list.createDiv({ cls: 'nimbus-live-issue' });
        setIcon(row.createSpan({ cls: 'nimbus-ic' }), 'alert-triangle');
        row.createSpan({ cls: 'nimbus-live-issue-path', text: x.path });
        row.createSpan({ cls: 'nimbus-live-issue-why', text: x.reason });
      }
      if (prog.stuck.length > 5) list.createDiv({ cls: 'nimbus-live-desc', text: `And ${prog.stuck.length - 5} more` });
    }

    if (warning) {
      const w = el.createDiv({ cls: 'nimbus-account-warn' });
      setIcon(w.createSpan({ cls: 'nimbus-ic' }), 'alert-triangle');
      w.createSpan({ text: warning });
    }

    const actions = el.createDiv({ cls: 'nimbus-live-actions' });
    const button = (label: string, key: string | null, onClick: () => void, cls = '') => {
      const b = actions.createEl('button', { cls });
      if (key && this.running === key) setIcon(b.createSpan({ cls: 'nimbus-ic nimbus-spin' }), 'loader-2');
      b.createSpan({ text: label });
      b.disabled = !!this.running;
      b.onclick = onClick;
    };
    if (!configured || tone === 'error') {
      button('Connect', null, () => plugin.connect(), 'mod-cta');
      return;
    }
    if (mismatch) {
      button('Replace with this vault', null, () => void plugin.replaceVault(), 'mod-cta');
      button('Disconnect', null, () => plugin.confirmDisconnect());
      return;
    }
    if (rejected) button('Manage devices', null, () => plugin.openDashboard('/dashboard/devices'), 'mod-cta');
    if (!s.onboarded) button('Set up sync', null, () => plugin.openOnboarding(), 'mod-cta');
    if (prog.stuck.length) button('Fix sync errors', 'fix', () => void this.act('fix', () => plugin.engine.fixSyncErrors()), 'mod-cta');
    if (prog.conflicts) button(`Resolve ${prog.conflicts} conflict${prog.conflicts === 1 ? '' : 's'}`, null, () => plugin.resolveConflicts(), 'mod-cta');
    if (conn === 'open') button('Resync now', 'sync', () => void this.act('sync', () => plugin.refreshStatusAsync()));
    else button('Reconnect', 'sync', () => void this.act('sync', () => plugin.refreshStatusAsync()));
    button('Disconnect', null, () => plugin.confirmDisconnect());
  }

  private renderDevices() {
    const el = this.devicesEl;
    if (!el?.isConnected) return;
    const plugin = this.plugin;
    const open = plugin.connectionState() === 'open';
    const peers = plugin.onlinePeers();
    const self = plugin.selfDeviceId();
    const sig = [open, peers.map((p) => `${p.deviceId}:${p.device}:${p.editing ?? ''}`).join(',')].join('|');
    if (sig === this.devicesSig) return;
    this.devicesSig = sig;
    el.empty();
    if (!open || !peers.length) {
      el.createDiv({ cls: 'nimbus-tree-empty', text: 'Devices online right now show here while this device is connected.' });
      return;
    }
    const sorted = [...peers].sort((a, b) => (a.deviceId === self ? -1 : b.deviceId === self ? 1 : a.device.localeCompare(b.device)));
    for (const p of sorted) {
      const row = el.createDiv({ cls: 'nimbus-device-row' });
      setIcon(row.createSpan({ cls: 'nimbus-ic' }), /iphone|android|pixel|galaxy|phone/i.test(p.device) ? 'smartphone' : /ipad|tablet/i.test(p.device) ? 'tablet' : 'monitor');
      row.createSpan({ cls: 'nimbus-device-name', text: p.device || 'Device' });
      const what = p.editing ? `Editing ${p.editing.split('/').pop()?.replace(/\.md$/, '') ?? p.editing}` : 'Online';
      row.createSpan({ cls: 'nimbus-device-meta', text: p.deviceId === self ? `This device. ${what}` : what });
    }
  }

  private section(parent: HTMLElement, key: string, title: string | null, reason: string | null): HTMLElement {
    const el = parent.createDiv({ cls: 'nimbus-section' });
    this.sections[key] = el;
    if (title) new Setting(el).setName(title).setHeading();
    if (reason) {
      el.addClass('is-disabled');
      el.createDiv({ cls: 'nimbus-section-reason', text: reason });
    }
    const body = el.createDiv({ cls: 'nimbus-section-body' });
    if (reason) {
      body.setAttr('inert', '');
      body.setAttr('aria-disabled', 'true');
    }
    return body;
  }

  private buildAccount(parent: HTMLElement) {
    const plugin = this.plugin;
    const s = plugin.settings;
    const card = parent.createDiv({ cls: 'nimbus-account' });
    this.sections.account = card;
    this.liveEl = card.createDiv({ cls: 'nimbus-live' });
    this.liveSig = '';
    this.gateSig = this.gate();
    this.renderAccount();
    this.startTimer();
  }

  private buildDeviceName(setting: Setting) {
    const plugin = this.plugin;
    const s = plugin.settings;
    setting
      .setName('Device name')
      .setDesc('How this device shows on your other devices and in the dashboard.')
      .addText(t => {
        t.setPlaceholder(plugin.deviceName()).setValue(s.deviceName);
        t.inputEl.addEventListener('change', () => {
          const v = t.getValue().trim();
          if (v === s.deviceName) return;
          void plugin.renameDevice(v);
        });
      });
  }

  private buildTour(setting: Setting) {
    setting
      .setName('Tour')
      .setDesc('A short walk through these settings.')
      .addButton(b => b.setButtonText('Start tour').onClick(() => this.startTour()));
  }

  private buildWhatsNew(parent: HTMLElement) {
    new Setting(parent)
      .setName("What's new")
      .setDesc(`Changes in version ${this.plugin.manifest.version}.`)
      .addButton(b => b.setButtonText('Show').onClick(() => new WhatsNewModal(this.app, this.plugin.manifest.version, '').open()));
  }

  private buildDevices: Build = (body) => {
    this.devicesEl = body.createDiv({ cls: 'nimbus-devices' });
    this.devicesSig = '';
    this.renderDevices();
    new Setting(body)
      .setName('Manage devices')
      .setDesc('Rename devices or sign them out from the dashboard.')
      .addButton(b => b.setButtonText('Open dashboard').onClick(() => this.plugin.openDashboard('/dashboard/devices')));
  };

  private buildSync: Build = (body) => {
    const plugin = this.plugin;
    const s = plugin.settings;
    new Setting(body)
      .setName('Sync attachments')
      .setDesc(`Images, PDFs and other files, up to ${s.account?.attachmentMb ?? 50} MB each.`)
      .addToggle(t => t
        .setValue(s.syncAttachments)
        .onChange(async v => {
          s.syncAttachments = v;
          await plugin.saveSettings();
        }));
    new Setting(body)
      .setName('Folders')
      .setDesc('Untick a folder to keep it on this device only.');
    renderFolderTree(body.createDiv(), this.app, s.excludeFolders, (p) => isExcluded(p, this.app.vault.configDir, s.excludePaths), async (ex) => {
      s.excludeFolders = ex;
      await plugin.saveSettings();
    });
  };

  private buildBackups: Build = (body) => {
    const plugin = this.plugin;
    const days = plugin.settings.account?.backupDays;
    new Setting(body)
      .setName('Cloud backups')
      .setDesc(days ? `Nimbus saves a copy of your notes every day and keeps it for ${days} days.` : 'Nimbus saves a copy of your notes every day.');
    const cloud = body.createDiv({ cls: 'nimbus-backups' });
    if (!this.gate()) renderCloudBackups(cloud, plugin.engine.api, this.app);
    new Setting(body)
      .setName('On this device')
      .setDesc('Copies saved in this vault in case you are offline.');
    this.backupListEl = body.createDiv({ cls: 'nimbus-backups' });
    this.renderBackups();
  };

  private buildSettingsSync = (body: HTMLElement, rerender: () => void) => {
    const plugin = this.plugin;
    const s = plugin.settings;
    if (s.account?.settingsSync === false) {
      new Setting(body)
        .setName('Sync settings across devices')
        .setDesc('Settings sync is on the Plus and Pro plans.')
        .addButton(b => b.setButtonText('Request Plus').onClick(() => plugin.openDashboard('/dashboard/profile')));
      return;
    }
    new Setting(body)
      .setName('Sync settings across devices')
      .setDesc('Theme, hotkeys, core plugins, your community plugin list and CSS snippets. Plugin settings never sync.')
      .addToggle(t => t
        .setValue(s.settingsSync)
        .onChange(async v => {
          s.settingsSync = v;
          plugin.settingsSyncNote = '';
          await plugin.saveSettings();
          if (v) await plugin.runSettingsSync(true);
          rerender();
        }));
    if (plugin.settingsSyncNote) body.createDiv({ cls: 'nimbus-section-reason', text: plugin.settingsSyncNote });
  };

  private buildAppearance: Build = (body) => {
    const plugin = this.plugin;
    const s = plugin.settings;
    new Setting(body)
      .setName('Floating button')
      .setDesc('A button in your notes with Resync now and Open dashboard. Drag it or the status pill to move them.')
      .addToggle(t => t
        .setValue(s.fabEnabled)
        .onChange(async v => {
          s.fabEnabled = v;
          await plugin.saveSettings();
          plugin.refreshWidgets();
          if (this.paged) this.update();
        }));
  };

  private summaries() {
    const s = this.plugin.settings;
    const peers = this.plugin.connectionState() === 'open' ? this.plugin.onlinePeers().length : 0;
    const off = s.excludeFolders.length;
    return {
      devices: peers ? `${peers} online` : '',
      sync: [s.syncAttachments ? 'Attachments on' : 'Attachments off', off ? `${off} folder${off === 1 ? '' : 's'} off` : ''].filter(Boolean).join(', '),
      backups: s.account?.backupDays ? `Daily, ${s.account.backupDays} days` : 'Daily',
      settingsSync: s.account?.settingsSync === false ? 'Plus and Pro' : s.settingsSync ? 'On' : 'Off',
      appearance: s.fabEnabled ? 'Floating button on' : 'Floating button off',
    };
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    if (!this.paged) return [];
    const page = (name: string, desc: string, value: () => string, build: (body: HTMLElement, rerender: () => void) => void): SettingDefinitionItem => ({
      type: 'page',
      name,
      desc,
      displayValue: value,
      status: () => (this.gate() ? 'warning' : null),
      page: () => {
        const p: SettingPage = makePage(name, (el) => {
          this.sections = {};
          build(this.section(el, name, null, this.gate()), () => p.display());
        }, () => { this.devicesEl = undefined; this.backupListEl = undefined; });
        return p;
      },
    });
    const sum = () => this.summaries();
    return [
      { name: 'Account', desc: 'Sync status, account and device name.', aliases: ['connect', 'disconnect', 'reconnect', 'resync', 'device name'], render: (setting) => {
        const host = setting.settingEl;
        host.empty();
        host.className = 'nimbus-settings nimbus-account-host';
        this.sections = {};
        this.buildAccount(host);
        return () => { window.clearInterval(this.liveTimer); this.liveEl = undefined; };
      } },
      { name: 'Device name', desc: 'How this device shows on your other devices and in the dashboard.', aliases: ['rename'], render: (setting) => this.buildDeviceName(setting) },
      page('Devices', 'Devices online now and where to manage them.', () => sum().devices, this.buildDevices),
      page('What syncs', 'Attachments and which folders sync.', () => sum().sync, this.buildSync),
      page('Backups', 'Bring back notes from the cloud or this device.', () => sum().backups, this.buildBackups),
      page('Settings sync', 'Keep theme, hotkeys and plugins the same on every device.', () => sum().settingsSync, this.buildSettingsSync),
      page('Appearance', 'The floating button and status pill.', () => sum().appearance, this.buildAppearance),
      { name: "What's new", desc: `Changes in version ${this.plugin.manifest.version}.`, render: (setting) => {
        setting.addButton(b => b.setButtonText('Show').onClick(() => new WhatsNewModal(this.app, this.plugin.manifest.version, '').open()));
      } },
      { name: 'Tour', desc: 'A short walk through these settings.', aliases: ['help', 'guide'], render: (setting) => this.buildTour(setting) },
    ];
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('nimbus-settings');
    this.sections = {};
    const s = this.plugin.settings;
    const reason = this.gate();
    this.buildAccount(containerEl);
    this.buildDeviceName(new Setting(containerEl));
    this.buildDevices(this.section(containerEl, 'devices', 'Devices', reason));
    this.buildSync(this.section(containerEl, 'sync', 'What syncs', reason));
    this.buildBackups(this.section(containerEl, 'backups', 'Backups', reason));
    this.buildSettingsSync(this.section(containerEl, 'settings-sync', 'Settings sync', reason), () => this.display());
    this.buildAppearance(this.section(containerEl, 'appearance', 'Appearance', reason));
    const more = this.section(containerEl, 'whats-new', null, null);
    this.buildWhatsNew(more);
    this.buildTour(new Setting(more));

    if (!reason && !s.tourDone && this.plugin.connectionState() === 'open' && s.onboarded) {
      window.setTimeout(() => { if (!s.tourDone) this.startTour(); }, 400);
    }
  }
}
