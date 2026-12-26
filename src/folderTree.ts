import { App, setIcon } from 'obsidian';

export function isFolderExcluded(path: string, excludeFolders: string[]): boolean {
  for (const f of excludeFolders) if (path === f || path.startsWith(f + '/')) return true;
  return false;
}

type Node = { path: string; name: string; children: Node[] };

function buildTree(app: App, hidden: (path: string) => boolean): Node[] {
  const nodes = new Map<string, Node>();
  const roots: Node[] = [];
  const folders = app.vault.getAllFolders(false)
    .map((f) => f.path)
    .filter((p) => p && !hidden(p))
    .sort((a, b) => a.localeCompare(b));
  for (const path of folders) {
    const node: Node = { path, name: path.split('/').pop() ?? path, children: [] };
    nodes.set(path, node);
    const parent = path.includes('/') ? nodes.get(path.slice(0, path.lastIndexOf('/'))) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}

export function renderFolderTree(
  container: HTMLElement,
  app: App,
  excluded: string[],
  hidden: (path: string) => boolean,
  onChange: (excluded: string[]) => void,
): void {
  container.empty();
  container.addClass('nimbus-tree');
  const roots = buildTree(app, hidden);
  if (!roots.length) {
    container.createDiv({ cls: 'nimbus-tree-empty', text: 'This vault has no folders yet. All your notes sync.' });
    return;
  }
  const open = new Set<string>(roots.map((r) => r.path));
  const state = new Set(excluded);

  const draw = () => {
    container.empty();
    const walk = (nodes: Node[], depth: number, inherited: boolean) => {
      for (const n of nodes) {
        const self = state.has(n.path);
        const off = inherited || self;
        const row = container.createDiv({ cls: 'nimbus-tree-row' + (off ? ' is-off' : '') });
        row.setCssProps({ '--nimbus-depth': String(depth) });
        const caret = row.createSpan({ cls: 'nimbus-tree-caret' + (n.children.length ? '' : ' is-leaf') });
        if (n.children.length) {
          setIcon(caret, open.has(n.path) ? 'nimbus-down' : 'nimbus-right');
          caret.onClickEvent(() => { if (open.has(n.path)) open.delete(n.path); else open.add(n.path); draw(); });
        }
        const label = row.createEl('label', { cls: 'nimbus-tree-label' });
        const box = label.createEl('input', { type: 'checkbox' });
        box.checked = !off;
        box.disabled = inherited;
        box.onchange = () => {
          if (box.checked) state.delete(n.path);
          else {
            state.add(n.path);
            for (const p of [...state]) if (p !== n.path && p.startsWith(n.path + '/')) state.delete(p);
          }
          onChange([...state].sort());
          draw();
        };
        setIcon(label.createSpan({ cls: 'nimbus-tree-ic' }), 'nimbus-folder');
        label.createSpan({ cls: 'nimbus-tree-name', text: n.name });
        if (inherited) label.createSpan({ cls: 'nimbus-tree-meta', text: 'off with its folder' });
        if (n.children.length && open.has(n.path)) walk(n.children, depth + 1, off);
      }
    };
    walk(roots, 0, false);
  };
  draw();
}
