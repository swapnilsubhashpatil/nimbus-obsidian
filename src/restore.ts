import { App, Modal, Notice } from 'obsidian';
import { plural } from './format';
import { describe } from './sync/errors';

export type PickItem = { path: string; tag: string; warn?: boolean };

export type RestoreSource = {
  title: string;
  empty: string;
  load(): Promise<PickItem[] | null>;
  restore(paths: string[]): Promise<number>;
};

const SHOWN = 300;

export class RestoreModal extends Modal {
  private picked = new Set<string>();

  constructor(app: App, private source: RestoreSource, private onDone: () => void = () => undefined) {
    super(app);
  }

  async onOpen() {
    this.modalEl.addClass('nimbus-restore');
    this.titleEl.setText(this.source.title);
    const { contentEl } = this;
    const status = contentEl.createEl('p', { cls: 'nimbus-ob-sub', text: 'Loading notes' });
    const items = await this.source.load().catch(() => null);
    if (!items) {
      status.setText('This backup could not load. Check your connection and try again.');
      return;
    }
    if (!items.length) {
      status.setText(this.source.empty);
      return;
    }
    items.sort((a, b) => a.path.localeCompare(b.path));
    status.setText('Tick the notes you want back. The backup copy replaces the current one on all your devices. Nimbus first saves a copy of your notes on this device.');

    let filter = '';
    const search = contentEl.createEl('input', { type: 'search', cls: 'nimbus-restore-search', placeholder: 'Search notes' });
    search.setAttr('aria-label', 'Search notes');
    const list = contentEl.createDiv({ cls: 'nimbus-restore-list' });
    const more = contentEl.createDiv({ cls: 'nimbus-hint' });
    const foot = contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    const toggle = foot.createEl('button', { cls: 'nimbus-foot-start' });
    const go = foot.createEl('button', { cls: 'mod-cta' });

    const visible = () => items.filter((n) => !filter || n.path.toLowerCase().includes(filter));
    const allOn = (rows: PickItem[]) => rows.length > 0 && rows.every((n) => this.picked.has(n.path));
    const refresh = () => {
      go.setText(this.picked.size ? `Restore ${plural(this.picked.size, 'note')}` : 'Restore');
      go.disabled = this.picked.size === 0;
      toggle.setText(allOn(visible()) ? 'Clear' : 'Select all');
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
        const name = item.path.split('/').pop() ?? item.path;
        const text = row.createDiv({ cls: 'nimbus-restore-path' });
        text.createDiv({ cls: 'nimbus-ellipsis', text: name.replace(/\.md$/, '') });
        if (name !== item.path) text.createDiv({ cls: 'nimbus-row-desc nimbus-ellipsis', text: item.path.slice(0, -name.length - 1) });
        row.createSpan({ cls: 'nimbus-restore-tag' + (item.warn ? ' is-warn' : ''), text: item.tag });
      }
      list.toggle(rows.length > 0);
      more.setText(rows.length > SHOWN ? `Showing ${SHOWN} of ${rows.length.toLocaleString()}. Search to find a note.` : rows.length ? '' : 'No notes match.');
      more.toggle(!!more.textContent);
      refresh();
    };
    search.oninput = () => { filter = search.value.trim().toLowerCase(); draw(); };
    toggle.onclick = () => {
      const rows = visible();
      const on = !allOn(rows);
      for (const n of rows) {
        if (on) this.picked.add(n.path);
        else this.picked.delete(n.path);
      }
      draw();
    };
    go.onclick = async () => {
      go.disabled = true;
      go.setText('Restoring');
      try {
        const n = await this.source.restore([...this.picked]);
        new Notice(n ? `Nimbus: restored ${plural(n, 'note')}.` : 'Nimbus: these notes already match the backup.');
      } catch (e) {
        new Notice(`Nimbus: the restore did not finish. ${describe(e)}`);
        refresh();
        return;
      }
      this.close();
      this.onDone();
    };
    draw();
  }

  onClose() {
    this.contentEl.empty();
  }
}
