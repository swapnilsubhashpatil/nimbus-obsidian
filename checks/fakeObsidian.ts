export class TAbstractFile {
  path = '';
  name = '';
}

export class TFile extends TAbstractFile {
  content = '';
  stat = { mtime: 0, size: 0 };
  constructor(path: string, content: string) {
    super();
    this.path = path;
    this.name = path.split('/').pop() ?? path;
    this.setContent(content);
  }
  setContent(content: string) {
    this.content = content;
    this.stat = { mtime: this.stat.mtime + 1, size: content.length };
  }
}

export class TFolder extends TAbstractFile {}

export class Notice {
  constructor(public message: string) {}
}

export function normalizePath(p: string): string {
  return p;
}

export async function requestUrl(): Promise<never> {
  throw new Error('no network in checks');
}

export class App {}
