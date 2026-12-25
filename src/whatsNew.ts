import { App, Modal } from 'obsidian';
import changelog from '@shared/changelog.json';

type Entry = { version: string; notes: string[] };
const entries: unknown = changelog;
const NOTES: [string, string[]][] = (entries as Entry[]).map((e) => [e.version, e.notes]);

const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);

export function newer(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export function notesSince(current: string, seen: string): [string, string[]][] {
  if (!seen) return NOTES.filter(([v]) => v === current);
  return NOTES.filter(([v]) => newer(v, seen) && !newer(v, current)).slice(0, 3);
}

export class WhatsNewModal extends Modal {
  constructor(app: App, private current: string, private seen: string) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass('nimbus-whatsnew');
    this.titleEl.setText(`What's new in Nimbus ${this.current}`);
    const list = notesSince(this.current, this.seen);
    const entries = list.length ? list : NOTES.slice(0, 1);
    for (const [v, items] of entries) {
      if (entries.length > 1) this.contentEl.createDiv({ cls: 'nimbus-whatsnew-version', text: `Version ${v}` });
      const ul = this.contentEl.createEl('ul', { cls: 'nimbus-whatsnew-list' });
      for (const item of items) ul.createEl('li', { text: item });
    }
    const foot = this.contentEl.createDiv({ cls: 'nimbus-ob-foot' });
    foot.createEl('button', { cls: 'mod-cta', text: 'Got it' }).onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}
