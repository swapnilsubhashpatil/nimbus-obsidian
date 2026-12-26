import { App, TFile, normalizePath } from 'obsidian';
import { BACKUP_NAME as NAME, expiredBackups, localDay } from './retention';

export type BackupInfo = { name: string; daily: boolean; createdAt: number; bytes: number };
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
    for (const name of await this.names()) {
      const stat = await this.app.vault.adapter.stat(this.file(name));
      out.push({
        name,
        daily: !name.includes('pre-restore'),
        createdAt: stat?.mtime ?? new Date(`${name.slice(0, 10)}T12:00:00`).getTime(),
        bytes: stat?.size ?? 0,
      });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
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

  async saveBefore(): Promise<void> {
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
    await this.create(`${localDay()}-pre-restore-${stamp}.json`);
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
    await this.saveBefore();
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
