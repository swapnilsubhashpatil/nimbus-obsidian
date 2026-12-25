import { App, Modal, Notice, Setting } from 'obsidian';
import type { CloudBackup, SyncApi } from './sync/api';
import { formatBytes } from './backup';

const SHOWN = 300;

function dayLabel(date: string): string {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00` : date);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

export class CloudRestoreModal extends Modal {
  private picked = new Set<string>();
  private notes: { path: string; size: number }[] = [];
  private filter = '';

  constructor(app: App, private api: SyncApi, private backup: CloudBackup) {
    super(app);
  }

  async onOpen() {
    this.modalEl.addClass('nimbus-restore');
    const { contentEl } = this;
    contentEl.createEl('h2', { text: `Restore from ${dayLabel(this.backup.date)}` });
    const status = contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Loading notes in this backup' });
    const notes = await this.api.backupNotes(this.backup.id);
    if (!notes) {
      status.setText('This backup could not load. Check your connection and try again.');
      return;
    }
    if (!notes.length) {
      status.setText('This backup has no notes.');
      return;
    }
    this.notes = notes.sort((a, b) => a.path.localeCompare(b.path));
    for (const n of this.notes) this.picked.add(n.path);
    status.setText('Pick the notes to bring back. They replace the current versions on all your devices.');

    const search = contentEl.createEl('input', { type: 'search', cls: 'nimbus-restore-search', placeholder: 'Filter by name or folder' });
    const list = contentEl.createDiv({ cls: 'nimbus-restore-list' });
    const more = contentEl.createDiv({ cls: 'nimbus-tree-empty' });
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    const toggle = foot.createEl('button');
    const go = foot.createEl('button', { cls: 'mod-warning' });

    const visible = () => this.notes.filter((n) => !this.filter || n.path.toLowerCase().includes(this.filter));
    const refresh = () => {
      go.setText(`Restore ${this.picked.size} note${this.picked.size === 1 ? '' : 's'}`);
      go.disabled = this.picked.size === 0;
      toggle.setText(visible().every((n) => this.picked.has(n.path)) ? 'Select none' : 'Select all');
    };
    const draw = () => {
      list.empty();
      const rows = visible();
      for (const item of rows.slice(0, SHOWN)) {
        const row = list.createEl('label', { cls: 'nimbus-restore-row' });
        const box = row.createEl('input', { type: 'checkbox' });
        box.checked = this.picked.has(item.path);
        box.onchange = () => {
          if (box.checked) this.picked.add(item.path);
          else this.picked.delete(item.path);
          refresh();
        };
        row.createSpan({ cls: 'nimbus-restore-path', text: item.path });
        row.createSpan({ cls: 'nimbus-restore-tag', text: formatBytes(item.size) });
      }
      more.setText(rows.length > SHOWN ? `Showing ${SHOWN} of ${rows.length}. Filter to find a note.` : rows.length ? '' : 'No notes match.');
      refresh();
    };
    search.oninput = () => { this.filter = search.value.trim().toLowerCase(); draw(); };
    toggle.onclick = () => {
      const rows = visible();
      const on = !rows.every((n) => this.picked.has(n.path));
      for (const n of rows) {
        if (on) this.picked.add(n.path);
        else this.picked.delete(n.path);
      }
      draw();
    };
    go.onclick = async () => {
      go.disabled = true;
      go.setText('Restoring');
      const all = this.picked.size === this.notes.length;
      const res = await this.api.restoreBackup(this.backup.id, all ? undefined : [...this.picked]);
      if ('error' in res) {
        new Notice(`Nimbus: restore did not finish. ${res.error}`);
        refresh();
        return;
      }
      new Notice(`Nimbus: restored ${res.restored} note${res.restored === 1 ? '' : 's'}. They arrive on this device in a moment.`);
      this.close();
    };
    draw();
  }

  onClose() {
    this.contentEl.empty();
  }
}

export function renderCloudBackups(el: HTMLElement, api: SyncApi, app: App): void {
  el.empty();
  el.createDiv({ cls: 'nimbus-tree-empty', text: 'Loading backups' });
  void api.backups().then((list) => {
    if (!el.isConnected) return;
    el.empty();
    if (!list) {
      const row = new Setting(el).setName('Backups could not load').setDesc('Check your connection and try again.');
      row.addButton((b) => b.setButtonText('Try again').onClick(() => renderCloudBackups(el, api, app)));
      return;
    }
    if (!list.length) {
      el.createDiv({ cls: 'nimbus-tree-empty', text: 'No cloud backups yet. Nimbus makes the first one tonight.' });
      return;
    }
    for (const b of list) {
      new Setting(el)
        .setName(dayLabel(b.date))
        .setDesc(`${b.notes} note${b.notes === 1 ? '' : 's'}, ${formatBytes(b.bytes)}`)
        .addButton((btn) => btn.setButtonText('Restore').onClick(() => new CloudRestoreModal(app, api, b).open()));
    }
  });
}
