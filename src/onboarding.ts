import { App, Modal, Notice, Setting, setIcon } from 'obsidian';
import { renderFolderTree } from './folderTree';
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
    contentEl.createEl('h2', { text: `Connected as ${this.host.deviceName()}` });
    const server = contentEl.createDiv({ cls: 'nimbus-ob-fact nimbus-ob-server' });
    setIcon(server.createSpan({ cls: 'nimbus-ob-ic' }), 'server');
    server.createSpan({ text: `Server ${this.host.server() || 'unknown'}. Only continue if this is your Nimbus server.` });
    contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Choose what this device syncs. Unticked folders stay local only. You can change this later in settings.' });
    const tree = contentEl.createDiv();
    renderFolderTree(tree, this.host.app, this.host.settings.excludeFolders, (p) => this.host.hidden(p), (ex) => {
      this.host.settings.excludeFolders = ex;
      void this.host.save();
    });
    new Setting(contentEl)
      .setName('Sync attachments')
      .setDesc('Images, PDFs, canvas and other non-markdown files, up to 50 MB each.')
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
      contentEl.createEl('h2', { text: 'Could not reach the server' });
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Check the connection and try again. Nothing has been synced yet.' });
      const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
      foot.createEl('button', { text: 'Back' }).onclick = () => { this.step = 1; this.render(); };
      foot.createEl('button', { cls: 'mod-cta', text: 'Retry' }).onclick = async () => { this.pre = await this.host.preflight(); this.render(); };
      return;
    }
    const both = p.local > 0 && p.server > 0;
    contentEl.createEl('h2', { text: both ? 'Both sides already have notes' : 'Ready to sync' });
    const facts = contentEl.createDiv({ cls: 'nimbus-ob-facts' });
    const fact = (icon: string, text: string) => {
      const row = facts.createDiv({ cls: 'nimbus-ob-fact' });
      setIcon(row.createSpan({ cls: 'nimbus-ob-ic' }), icon);
      row.createSpan({ text });
    };
    fact('laptop', `${p.local} file${p.local === 1 ? '' : 's'} on this device`);
    fact('cloud', `${p.server} file${p.server === 1 ? '' : 's'} on the server`);
    if (both) fact('git-merge', `${p.overlap} in both places, ${p.differing} with different content`);

    if (both) {
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Pick how to combine them. Merge is safe: files that differ are merged line by line and you are asked only when the same lines changed on both sides.' });
      const opts = contentEl.createDiv({ cls: 'nimbus-ob-options' });
      const option = (value: Strategy, title: string, meta: string) => {
        const btn = opts.createEl('button', { cls: 'nimbus-ob-opt' + (this.strategy === value ? ' is-selected' : '') });
        btn.setAttr('role', 'radio');
        btn.setAttr('aria-checked', String(this.strategy === value));
        btn.createDiv({ cls: 'nimbus-ob-opttitle', text: title });
        btn.createDiv({ cls: 'nimbus-ob-optmeta', text: meta });
        btn.onclick = () => { this.strategy = value; this.render(); };
      };
      option('merge', 'Merge both', 'Keep everything from both sides. Recommended.');
      option('server', 'Server wins', `Overwrite the ${p.differing} differing local file${p.differing === 1 ? '' : 's'} with the server copy. Local-only files still upload.`);
      option('local', 'This device wins', `Overwrite the server with this device's copy of the ${p.differing} differing file${p.differing === 1 ? '' : 's'}. Other devices pick up the change.`);
    } else {
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: p.local ? 'This vault will be uploaded to the server and mirrored to your Drive folder.' : p.server ? 'The server copy will be downloaded into this vault.' : 'Nothing to move yet. New notes sync as you write them.' });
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
      new Notice(`Nimbus: first sync hit a problem: ${(e as Error).message}`);
    }
    this.done = true;
    this.step = 4;
    this.render();
  }

  private showProgress(p: SyncProgress) {
    const el = this.progressEl;
    if (!el) return;
    const label = p.phase === 'pulling' ? 'Downloading' : p.phase === 'pushing' ? 'Uploading' : p.phase === 'reconciling' ? 'Comparing' : 'Working';
    el.setText(p.total ? `${label} ${p.done}/${p.total}` : label);
  }

  private renderProgress() {
    const { contentEl } = this;
    if (this.step === 3) {
      contentEl.createEl('h2', { text: 'Syncing' });
      const row = contentEl.createDiv({ cls: 'nimbus-ob-progress' });
      setIcon(row.createSpan({ cls: 'nimbus-ob-ic nimbus-spin' }), 'loader-2');
      this.progressEl = row.createSpan({ text: 'Starting' });
      contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'You can keep working. Conflicts, if any, open one at a time when this finishes.' });
      return;
    }
    contentEl.createEl('h2', { text: 'All set' });
    contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'This device now syncs live. The in-note pill shows who is on the vault and whether your edits are saved.' });
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    foot.createEl('button', { cls: 'mod-cta', text: 'Done' }).onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this.done) new Notice('Nimbus: setup is not finished. Open settings and press Set up sync to continue.');
  }
}
