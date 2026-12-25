import { App, Modal, Notice, Setting, TFile, normalizePath } from 'obsidian';
import { BACKUP_NAME as NAME, expiredBackups, localDay } from './retention';

export type BackupInfo = { name: string; label: string; createdAt: number; bytes: number };
type BackupFile = { version: 1; createdAt: number; notes: Record<string, string> };

export class Backups {
  constructor(private app: App, private dir: string) {}

  private file(name: string): string {
    return normalizePath(`${this.dir}/${name}`);
  }

  private async names(): Promise<string[]> {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) return [];
    return (await adapter.list(this.dir)).files.map((f) => f.split('/').pop() ?? f).filter((n) => NAME.test(n));
  }

  async list(): Promise<BackupInfo[]> {
    const out: BackupInfo[] = [];
    for (const name of (await this.names()).sort().reverse()) {
      const stat = await this.app.vault.adapter.stat(this.file(name));
      const day = name.slice(0, 10);
      out.push({
        name,
        label: name.includes('pre-restore') ? `${day}, before a restore` : day,
        createdAt: stat?.mtime ?? 0,
        bytes: stat?.size ?? 0,
      });
    }
    return out;
  }

  async create(name = `${localDay()}.json`): Promise<number> {
    const notes: Record<string, string> = {};
    for (const f of this.app.vault.getMarkdownFiles()) notes[f.path] = await this.app.vault.cachedRead(f);
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
    await adapter.write(this.file(name), JSON.stringify({ version: 1, createdAt: Date.now(), notes } satisfies BackupFile));
    return Object.keys(notes).length;
  }

  async runDaily(keepDays: number): Promise<boolean> {
    const today = `${localDay()}.json`;
    const made = !(await this.names()).includes(today);
    if (made) await this.create(today);
    await this.prune(keepDays);
    return made;
  }

  async prune(keepDays: number): Promise<void> {
    for (const name of expiredBackups(await this.names(), localDay(), keepDays)) {
      await this.app.vault.adapter.remove(this.file(name));
    }
  }

  async read(name: string): Promise<BackupFile | null> {
    try {
      const data = JSON.parse(await this.app.vault.adapter.read(this.file(name))) as BackupFile;
      return data && typeof data.notes === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  async remove(name: string): Promise<void> {
    await this.app.vault.adapter.remove(this.file(name));
  }

  async diff(name: string): Promise<{ path: string; state: 'missing' | 'changed'; content: string }[] | null> {
    const data = await this.read(name);
    if (!data) return null;
    const out: { path: string; state: 'missing' | 'changed'; content: string }[] = [];
    for (const [path, content] of Object.entries(data.notes)) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (!(f instanceof TFile)) out.push({ path, state: 'missing', content });
      else if ((await this.app.vault.cachedRead(f)) !== content) out.push({ path, state: 'changed', content });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async restore(items: { path: string; content: string }[]): Promise<number> {
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
    await this.create(`${localDay()}-pre-restore-${stamp}.json`);
    let n = 0;
    for (const { path, content } of items) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) {
        await this.app.vault.process(f, () => content);
      } else {
        const parts = path.split('/').slice(0, -1);
        for (let i = 1; i <= parts.length; i++) {
          const dir = parts.slice(0, i).join('/');
          if (!this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir).catch(() => undefined);
        }
        await this.app.vault.create(path, content);
      }
      n += 1;
    }
    return n;
  }
}

export class RestoreModal extends Modal {
  private picked = new Set<string>();

  constructor(app: App, private backups: Backups, private backup: BackupInfo, private onDone: () => void) {
    super(app);
  }

  async onOpen() {
    this.modalEl.addClass('nimbus-restore');
    const { contentEl } = this;
    contentEl.createEl('h2', { text: `Restore from ${this.backup.label}` });
    const status = contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Comparing with your vault' });
    const items = await this.backups.diff(this.backup.name);
    if (!items) {
      status.setText('This backup could not be read.');
      return;
    }
    if (!items.length) {
      status.setText('Every note in this backup matches your vault. Nothing to restore.');
      return;
    }
    status.setText('Pick the notes to bring back. Restored notes sync to your other devices. Notes created after this backup are left alone, and a copy of the current versions is saved first.');
    for (const i of items) this.picked.add(i.path);

    const list = contentEl.createDiv({ cls: 'nimbus-restore-list' });
    const boxes: HTMLInputElement[] = [];
    for (const item of items) {
      const row = list.createEl('label', { cls: 'nimbus-restore-row' });
      const box = row.createEl('input', { type: 'checkbox' });
      box.checked = true;
      boxes.push(box);
      box.onchange = () => {
        if (box.checked) this.picked.add(item.path);
        else this.picked.delete(item.path);
        refresh();
      };
      row.createSpan({ cls: 'nimbus-restore-path', text: item.path });
      row.createSpan({ cls: `nimbus-restore-tag is-${item.state}`, text: item.state === 'missing' ? 'deleted since' : 'changed since' });
    }

    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    const all = foot.createEl('button', { text: 'Select none' });
    all.onclick = () => {
      const on = this.picked.size === 0;
      boxes.forEach((b, i) => {
        b.checked = on;
        if (on) this.picked.add(items[i].path);
        else this.picked.delete(items[i].path);
      });
      refresh();
    };
    const go = foot.createEl('button', { cls: 'mod-warning' });
    const refresh = () => {
      go.setText(`Restore ${this.picked.size} note${this.picked.size === 1 ? '' : 's'}`);
      go.disabled = this.picked.size === 0;
      all.setText(this.picked.size ? 'Select none' : 'Select all');
    };
    refresh();
    go.onclick = async () => {
      go.disabled = true;
      go.setText('Restoring');
      try {
        const n = await this.backups.restore(items.filter((i) => this.picked.has(i.path)));
        new Notice(`Nimbus: restored ${n} note${n === 1 ? '' : 's'}`);
      } catch (e) {
        new Notice(`Nimbus: restore stopped: ${(e as Error).message}`);
      }
      this.close();
      this.onDone();
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function renderBackupList(el: HTMLElement, backups: Backups, app: App, rerender: () => void): void {
  el.empty();
  el.createDiv({ cls: 'nimbus-tree-empty', text: 'Loading backups' });
  void backups.list().then((list) => {
    el.empty();
    if (!list.length) {
      el.createDiv({ cls: 'nimbus-tree-empty', text: 'No copies on this device yet. The first one is made a minute after Obsidian starts.' });
      return;
    }
    for (const b of list) {
      new Setting(el)
        .setName(b.label)
        .setDesc(`${formatBytes(b.bytes)}${b.createdAt ? `, saved ${new Date(b.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`)
        .addButton((btn) => btn.setButtonText('Restore').onClick(() => new RestoreModal(app, backups, b, rerender).open()))
        .addExtraButton((btn) => btn.setIcon('trash-2').setTooltip('Delete this backup').onClick(async () => {
          await backups.remove(b.name);
          rerender();
        }));
    }
  });
}
