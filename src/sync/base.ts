import { App, normalizePath } from 'obsidian';

export class BaseStore {
  constructor(private app: App, private dir: string) {}

  private file(noteId: string): string {
    return normalizePath(`${this.dir}/${noteId}`);
  }

  private async ensureDir(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
  }

  async read(noteId: string): Promise<string | null> {
    const adapter = this.app.vault.adapter;
    const path = this.file(noteId);
    if (!(await adapter.exists(path))) return null;
    try {
      return await adapter.read(path);
    } catch {
      return null;
    }
  }

  async write(noteId: string, content: string): Promise<void> {
    await this.ensureDir();
    await this.app.vault.adapter.write(this.file(noteId), content);
  }

  async writeBinary(name: string, bytes: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    await this.app.vault.adapter.writeBinary(this.file(name), bytes);
  }

  async remove(noteId: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const path = this.file(noteId);
    if (await adapter.exists(path)) await adapter.remove(path);
  }
}
