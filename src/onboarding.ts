import { App, Modal, Notice, Setting, setIcon } from 'obsidian';
import { renderFolderTree } from './folderTree';
import { plural } from './format';
import { describe } from './sync/errors';
import type { NeoSettings, SyncProgress } from './types';

type Strategy = 'merge' | 'server' | 'local';
type Preflight = { local: number; server: number; overlap: number; differing: number } | null;

export type OnboardingHost = {
  app: App;
  settings: NeoSettings;
  deviceName(): string;
  server(): string;
  hidden(path: string): boolean;
  save(): Promise<void>;
  preflight(): Promise<Preflight>;
  run(strategy: Strategy, onProgress: (p: SyncProgress) => void): Promise<void>;
};

export class OnboardingModal extends Modal {
  private step: 1 | 2 | 3 | 4 = 1;
  private pre: Preflight = null;
  private strategy: Strategy = 'merge';
  private progressEl?: HTMLElement;
  private done = false;

  constructor(private host: OnboardingHost) {
    super(host.app);
  }

  onOpen() {
    this.modalEl.addClass('nimbus-onboard');
    this.scope.register([], 'Escape', (e) => { e.preventDefault(); });
    this.render();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    const head = contentEl.createDiv({ cls: 'nimbus-ob-head' });
    head.createDiv({ cls: 'nimbus-ob-step', text: `Step ${Math.min(this.step, 3)} of 3` });
    if (this.step === 1) this.renderScope();
    else if (this.step === 2) this.renderPreflight();
    else this.renderProgress();
  }

  private renderScope() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Choose what to sync' });
    const server = contentEl.createDiv({ cls: 'nimbus-ob-fact nimbus-ob-server' });
    setIcon(server.createSpan({ cls: 'nimbus-ob-ic' }), 'nimbus-lock');
    server.createSpan({ text: `Connecting to ${this.host.server() || 'an unknown address'}. Continue only if you know this address.` });
    contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Untick a folder to keep it on this device only. Nothing is deleted, and you can change this later in settings.' });
    const tree = contentEl.createDiv();
    renderFolderTree(tree, this.host.app, this.host.settings.excludeFolders, (p) => this.host.hidden(p), (ex) => {
      this.host.settings.excludeFolders = ex;
      void this.host.save();
    });
    new Setting(contentEl)
      .setName('Images and other files')
      .setDesc(`Sync images, PDFs and attachments${this.host.settings.account?.attachmentMb ? ` up to ${this.host.settings.account.attachmentMb} MB each` : ''}.`)
      .addToggle((t) => t.setValue(this.host.settings.syncAttachments).onChange(async (v) => {
        this.host.settings.syncAttachments = v;
        await this.host.save();
      }));
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    const next = foot.createEl('button', { cls: 'mod-cta', text: 'Continue' });
    next.onclick = async () => {
      next.disabled = true;
      next.setText('Checking');
      this.pre = await this.host.preflight();
      this.step = 2;
      this.render();
    };
  }

  private renderPreflight() {
    const { contentEl } = this;
    const p = this.pre;
    if (!p) {
      contentEl.createEl('h2', { text: 'Nimbus could not connect' });
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Check your internet connection and try again. Your notes have not changed.' });
      const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
      foot.createEl('button', { text: 'Back' }).onclick = () => { this.step = 1; this.render(); };
      foot.createEl('button', { cls: 'mod-cta', text: 'Try again' }).onclick = async () => { this.pre = await this.host.preflight(); this.render(); };
      return;
    }
    const both = p.local > 0 && p.server > 0;
    contentEl.createEl('h2', { text: both ? 'You have notes in both places' : 'Ready to sync' });
    const facts = contentEl.createDiv({ cls: 'nimbus-ob-facts' });
    const fact = (icon: string, text: string) => {
      const row = facts.createDiv({ cls: 'nimbus-ob-fact' });
      setIcon(row.createSpan({ cls: 'nimbus-ob-ic' }), icon);
      row.createSpan({ text });
    };
    fact('nimbus-laptop', `${plural(p.local, 'file')} on this device`);
    fact('nimbus-cloud', `${plural(p.server, 'file')} in your Nimbus account`);
    if (both) fact('nimbus-merge', p.differing ? `${plural(p.differing, 'file')} not the same in both places` : 'Files that are in both places are the same');

    if (both) {
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Choose how to combine them. No option deletes notes that are in only one place.' });
      const opts = contentEl.createDiv({ cls: 'nimbus-ob-options' });
      const changed = plural(p.differing, 'file');
      const option = (value: Strategy, title: string, meta: string) => {
        const btn = opts.createEl('button', { cls: 'nimbus-ob-opt' + (this.strategy === value ? ' is-selected' : '') });
        btn.setAttr('role', 'radio');
        btn.setAttr('aria-checked', String(this.strategy === value));
        btn.createDiv({ cls: 'nimbus-ob-opttitle', text: title });
        btn.createDiv({ cls: 'nimbus-ob-optmeta', text: meta });
        btn.onclick = () => { this.strategy = value; this.render(); };
      };
      option('merge', 'Keep everything (recommended)', 'Combines the text of notes that differ. If the same lines changed in both places, Nimbus asks you.');
      option('server', 'Use the notes from my account', `${changed} on this device ${p.differing === 1 ? 'is' : 'are'} replaced. Nimbus first saves a copy of your notes on this device.`);
      option('local', 'Use the notes from this device', `${changed} in your account ${p.differing === 1 ? 'is' : 'are'} replaced, also on your other devices. Files on this device do not change.`);
    } else {
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: p.local ? 'Nimbus copies your notes to your Drive folder. The notes on this device do not change.' : p.server ? 'Nimbus downloads your notes to this vault.' : 'Your vault is empty. New notes sync as you write them.' });
    }
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    foot.createEl('button', { text: 'Back' }).onclick = () => { this.step = 1; this.render(); };
    foot.createEl('button', { cls: 'mod-cta', text: 'Start sync' }).onclick = () => void this.start();
  }

  private async start() {
    this.step = 3;
    this.render();
    try {
      await this.host.run(this.strategy, (p) => this.showProgress(p));
    } catch (e) {
      new Notice(`Nimbus: the first sync did not finish. ${describe(e)}`);
    }
    this.done = true;
    this.step = 4;
    this.render();
  }

  private showProgress(p: SyncProgress) {
    const el = this.progressEl;
    if (!el) return;
    const label = p.phase === 'pulling' ? 'Downloading' : p.phase === 'pushing' ? 'Uploading' : p.phase === 'reconciling' ? 'Comparing' : 'Working';
    el.setText(p.total ? `${label} ${p.done} of ${p.total}` : label);
  }

  private renderProgress() {
    const { contentEl } = this;
    if (this.step === 3) {
      contentEl.createEl('h2', { text: 'Syncing' });
      const row = contentEl.createDiv({ cls: 'nimbus-ob-progress' });
      setIcon(row.createSpan({ cls: 'nimbus-ob-ic nimbus-spin' }), 'nimbus-spinner');
      this.progressEl = row.createSpan({ text: 'Starting' });
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'You can keep writing. If a note needs your choice, Nimbus asks when this finishes.' });
      return;
    }
    contentEl.createEl('h2', { text: 'All set' });
    contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Your notes now sync as you write. The status bar in each note shows when your edits are saved.' });
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    foot.createEl('button', { cls: 'mod-cta', text: 'Done' }).onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this.done) new Notice('Nimbus: setup is not finished. Open settings and select Finish setup to continue.');
  }
}
