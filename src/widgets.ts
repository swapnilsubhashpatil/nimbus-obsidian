import { MarkdownView, Platform, setIcon } from 'obsidian';
import type { Holder, Peer } from '@shared/protocol';
import type Nimbus from './main';
import type { WidgetAnchor } from './types';
import { ago, plural } from './format';
import { deviceIcon } from './icons';

export type Tone = 'ok' | 'busy' | 'warn' | 'offline' | 'off';
export type Status = { tone: Tone; icon: string; label: string; detail: string; spin?: boolean; done?: number; total?: number };

export const ANCHORS: Record<WidgetAnchor, string> = {
  'top-right': 'Top right',
  'top-center': 'Top center',
  'top-left': 'Top left',
  'bottom-right': 'Bottom right',
  'bottom-left': 'Bottom left',
};

const COLORS = ['blue', 'pink', 'purple', 'cyan', 'yellow'];
const deviceColors = new Map<string, string>();

function deviceColor(id: string): string {
  let color = deviceColors.get(id);
  if (!color) {
    color = COLORS[deviceColors.size % COLORS.length];
    deviceColors.set(id, color);
  }
  return color;
}

export function tile(parent: HTMLElement, icon: string, tone: Tone | 'accent' = 'accent', spin = false): HTMLElement {
  const el = parent.createSpan({ cls: 'nimbus-tile' + (spin ? ' nimbus-spin' : '') });
  el.dataset.tone = tone;
  setIcon(el, icon);
  return el;
}

export function deviceTile(parent: HTMLElement, p: Peer, editing = false): HTMLElement {
  const el = parent.createSpan({ cls: 'nimbus-tile nimbus-device' + (editing ? ' is-editing' : '') });
  el.setCssProps({ '--nimbus-tone': `var(--color-${deviceColor(p.deviceId)})` });
  setIcon(el, deviceIcon(p.device || ''));
  return el;
}

function insets(box: HTMLElement, header?: Element | null): { top: number; bottom: number } {
  const b = box.getBoundingClientRect();
  const h = header?.getBoundingClientRect();
  const nav = Platform.isMobile ? box.ownerDocument.querySelector('.mobile-navbar')?.getBoundingClientRect() : undefined;
  return {
    top: h?.height ? Math.max(0, h.bottom - b.top) : 0,
    bottom: nav?.height && nav.top < b.bottom ? b.bottom - nav.top : 0,
  };
}

type Drag = { start(): void; move(x: number, y: number): void; end(): void };

function makeDraggable(handle: HTMLElement, drag: Drag): void {
  handle.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const doc = handle.ownerDocument;
    const rect = handle.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6) return;
      if (!moved) {
        moved = true;
        drag.start();
      }
      ev.preventDefault();
      drag.move(ev.clientX - dx, ev.clientY - dy);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', up, true);
      doc.removeEventListener('pointercancel', up, true);
      if (!moved) return;
      drag.end();
      const swallow = (ce: MouseEvent) => {
        ce.stopPropagation();
        ce.preventDefault();
      };
      doc.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => doc.removeEventListener('click', swallow, true), 60);
    };
    doc.addEventListener('pointermove', move, true);
    doc.addEventListener('pointerup', up, true);
    doc.addEventListener('pointercancel', up, true);
  });
}

function onOutside(el: () => HTMLElement | undefined, inside: HTMLElement, close: () => void): () => void {
  const doc = inside.ownerDocument;
  const down = (e: PointerEvent) => {
    const t = e.target as Node;
    if (!inside.contains(t) && !el()?.contains(t)) close();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close();
  };
  doc.addEventListener('pointerdown', down, true);
  doc.addEventListener('keydown', key, true);
  return () => {
    doc.removeEventListener('pointerdown', down, true);
    doc.removeEventListener('keydown', key, true);
  };
}

type PopKind = 'devices' | 'status';

export class NoteBar {
  private layer?: HTMLElement;
  private bar!: HTMLElement;
  private devicesEl!: HTMLElement;
  private lockEl!: HTMLElement;
  private stateEl!: HTMLElement;
  private iconEl!: HTMLElement;
  private labelEl!: HTMLElement;
  private countEl!: HTMLElement;
  private fillEl!: HTMLElement;
  private pop?: { el: HTMLElement; kind: PopKind; sig: string; off: () => void };
  private snap?: HTMLElement;
  private dragging = false;
  private sigs: Record<string, string> = {};

  constructor(private plugin: Nimbus) {}

  mount(view: MarkdownView | null) {
    const s = this.plugin.settings;
    if (!view || !s.realtimeEnabled || !s.barEnabled) {
      this.destroy();
      return;
    }
    if (!this.layer || !view.contentEl.contains(this.layer)) {
      this.destroy();
      this.build(view.contentEl);
    }
    this.layer?.toggleClass('is-mobile', Platform.isMobile);
    this.layer?.toggleClass('is-compact', s.barCompact);
    if (this.layer) {
      const { top, bottom } = insets(this.layer, this.layer.closest('.workspace-leaf-content')?.querySelector('.view-header'));
      this.layer.dataset.anchor = s.widgetAnchor;
      this.layer.setCssProps({ '--nimbus-top': `${top}px`, '--nimbus-bottom': `${bottom}px` });
      this.layer.parentElement?.toggleClass('nimbus-host-top', Platform.isMobile && s.widgetAnchor.startsWith('top'));
    }
    this.render();
  }

  destroy() {
    this.closePopover();
    this.layer?.parentElement?.removeClasses(['nimbus-host', 'nimbus-host-top']);
    this.layer?.remove();
    this.layer = undefined;
    this.snap = undefined;
    this.dragging = false;
    this.sigs = {};
  }

  private build(container: HTMLElement) {
    container.addClass('nimbus-host');
    const layer = container.createDiv({ cls: 'nimbus-layer' });
    this.layer = layer;
    this.bar = layer.createDiv({ cls: 'nimbus-bar nimbus-anchored' });
    this.devicesEl = this.bar.createEl('button', { cls: 'nimbus-seg nimbus-bar-devices' });
    this.devicesEl.onclick = () => this.toggle('devices');
    this.lockEl = this.bar.createDiv({ cls: 'nimbus-seg nimbus-bar-lock' });
    this.stateEl = this.bar.createEl('button', { cls: 'nimbus-seg nimbus-bar-state' });
    this.stateEl.onclick = () => this.toggle('status');
    this.iconEl = this.stateEl.createSpan({ cls: 'nimbus-tile' });
    this.labelEl = this.stateEl.createSpan({ cls: 'nimbus-bar-label' });
    this.countEl = this.stateEl.createSpan({ cls: 'nimbus-bar-count' });
    this.fillEl = this.bar.createDiv({ cls: 'nimbus-bar-track' }).createDiv({ cls: 'nimbus-bar-fill' });
    this.drag(layer);
  }

  private changed(key: string, sig: string): boolean {
    if (this.sigs[key] === sig) return false;
    this.sigs[key] = sig;
    return true;
  }

  render() {
    if (!this.layer || this.dragging) return;
    const path = this.plugin.openPath();
    const peers = this.plugin.onlinePeers();
    const editing = (p: Peer) => !!path && p.editing === path;

    if (this.changed('devices', peers.map((p) => `${p.deviceId}${p.device}${editing(p)}`).join())) {
      this.devicesEl.empty();
      this.devicesEl.toggle(peers.length > 0);
      this.devicesEl.setAttr('aria-label', `${plural(peers.length, 'device')} online`);
      const shown = peers.length > 3 ? 2 : 3;
      peers.slice(0, shown).forEach((p) => deviceTile(this.devicesEl, p, editing(p)));
      if (peers.length > shown) this.devicesEl.createSpan({ cls: 'nimbus-tile nimbus-more', text: `+${peers.length - shown}` });
    }

    const { holder, blocked } = this.plugin.lockInfo();
    if (this.changed('lock', holder ? `${holder.deviceId}${holder.device}${blocked}` : '')) this.renderLock(holder, blocked);

    const st = this.plugin.barStatus();
    if (this.changed('state', `${st.tone}|${st.icon}|${st.label}|${st.detail}`)) {
      this.bar.dataset.tone = st.tone;
      this.iconEl.dataset.tone = st.tone;
      this.iconEl.toggleClass('nimbus-spin', !!st.spin);
      setIcon(this.iconEl, st.icon);
      this.labelEl.setText(st.label);
      this.stateEl.setAttr('aria-label', `${st.label}. ${st.detail}`);
    }
    const total = st.total ?? 0;
    if (this.changed('count', `${st.done}/${total}/${st.spin}`)) {
      this.countEl.toggle(total > 0);
      if (total) {
        this.countEl.setText(`${st.done} of ${total}`);
        this.countEl.setCssProps({ '--nimbus-ch': String(String(total).length * 2 + 4) });
      }
      this.bar.toggleClass('has-progress', total > 0);
      this.fillEl.setCssProps({ '--nimbus-pct': total ? String(Math.min(1, (st.done ?? 0) / total)) : '0' });
    }
    if (this.pop && this.pop.sig !== this.popSig(this.pop.kind)) this.fillPopover();
  }

  private renderLock(holder: Holder | null, blocked: boolean) {
    this.lockEl.empty();
    this.lockEl.toggle(!!holder && blocked);
    if (!holder || !blocked) return;
    setIcon(this.lockEl.createSpan({ cls: 'nimbus-ic' }), 'nimbus-lock');
    this.lockEl.createSpan({ cls: 'nimbus-bar-label nimbus-ellipsis', text: holder.device });
    this.lockEl.setAttr('aria-label', `${holder.device} is editing this note`);
  }

  private drag(layer: HTMLElement) {
    const { bar } = this;
    makeDraggable(bar, {
      start: () => {
        this.dragging = true;
        this.closePopover();
        bar.addClass('is-dragging');
        this.snap = layer.createDiv({ cls: 'nimbus-snap-layer' });
        for (const a of Object.keys(ANCHORS)) this.snap.createDiv({ cls: 'nimbus-snap nimbus-anchored' }).dataset.anchor = a;
      },
      move: (x, y) => {
        const c = layer.getBoundingClientRect();
        const clamp = (v: number, max: number) => Math.max(4, Math.min(v, max - 4));
        bar.setCssProps({ '--nimbus-x': `${clamp(x - c.left, c.width - bar.offsetWidth)}px`, '--nimbus-y': `${clamp(y - c.top, c.height - bar.offsetHeight)}px` });
        const near = this.nearest(layer);
        this.snap?.querySelectorAll<HTMLElement>('.nimbus-snap').forEach((el) => el.toggleClass('is-near', el.dataset.anchor === near));
      },
      end: () => {
        const best = this.nearest(layer);
        this.dragging = false;
        bar.removeClass('is-dragging');
        this.snap?.remove();
        this.snap = undefined;
        layer.dataset.anchor = best;
        this.plugin.settings.widgetAnchor = best;
        void this.plugin.saveSettings();
        this.plugin.mountBar();
      },
    });
  }

  private nearest(layer: HTMLElement): WidgetAnchor {
    const c = layer.getBoundingClientRect();
    const r = this.bar.getBoundingClientRect();
    const x = (r.left + r.width / 2 - c.left) / Math.max(1, c.width);
    const y = (r.top + r.height / 2 - c.top) / Math.max(1, c.height);
    if (y > 0.5) return x > 0.5 ? 'bottom-right' : 'bottom-left';
    return x < 0.36 ? 'top-left' : x > 0.64 ? 'top-right' : 'top-center';
  }

  closePopover() {
    this.pop?.off();
    this.pop?.el.remove();
    this.pop = undefined;
  }

  private toggle(kind: PopKind) {
    const same = this.pop?.kind === kind;
    this.closePopover();
    if (same || !this.layer) return;
    const el = this.layer.createDiv({ cls: 'nimbus-pop' });
    this.pop = { el, kind, sig: '', off: onOutside(() => this.pop?.el, this.bar, () => this.closePopover()) };
    this.fillPopover();
  }

  private popSig(kind: PopKind): string {
    const p = this.plugin;
    if (kind === 'devices') return this.sigs.devices ?? '';
    const prog = p.syncProgress();
    return [this.sigs.state, prog.conflicts, prog.stuck.map((x) => x.path + x.reason).join()].join('|');
  }

  private fillPopover() {
    if (!this.pop) return;
    const { el, kind } = this.pop;
    this.pop.sig = this.popSig(kind);
    el.empty();
    if (kind === 'devices') this.fillDevices(el);
    else this.fillStatus(el);
  }

  private fillDevices(el: HTMLElement) {
    const path = this.plugin.openPath();
    el.createDiv({ cls: 'nimbus-pop-title', text: 'Devices online' });
    for (const p of this.plugin.onlinePeers()) {
      const row = el.createDiv({ cls: 'nimbus-pop-row' });
      deviceTile(row, p);
      const text = row.createDiv({ cls: 'nimbus-pop-text' });
      text.createDiv({ cls: 'nimbus-ellipsis', text: p.device || 'Device' });
      const what = p.editing && p.editing === path ? 'In this note' : p.editing ? p.editing.split('/').pop()?.replace(/\.md$/, '') ?? '' : 'Online';
      text.createDiv({ cls: 'nimbus-row-desc nimbus-ellipsis', text: p.deviceId === this.plugin.selfDeviceId() ? `This device. ${what}` : what });
    }
  }

  private fillStatus(el: HTMLElement) {
    const p = this.plugin;
    const st = p.status();
    const prog = p.syncProgress();
    const head = el.createDiv({ cls: 'nimbus-pop-row' });
    tile(head, st.icon, st.tone, st.spin);
    const text = head.createDiv({ cls: 'nimbus-pop-text' });
    text.createDiv({ cls: 'nimbus-pop-name', text: st.label });
    text.createDiv({ cls: 'nimbus-row-desc', text: st.tone === 'ok' ? `Last synced ${ago(p.settings.lastSyncedAt)}.` : st.detail });
    for (const x of prog.stuck.slice(0, 5)) {
      const row = el.createDiv({ cls: 'nimbus-pop-issue' });
      row.createDiv({ cls: 'nimbus-ellipsis', text: x.path.split('/').pop() ?? x.path });
      row.createDiv({ cls: 'nimbus-row-desc', text: x.reason });
    }
    const foot = el.createDiv({ cls: 'nimbus-pop-foot' });
    const button = (label: string, run: () => void, cta = false) => {
      foot.createEl('button', { text: label, cls: cta ? 'mod-cta' : '' }).onclick = () => {
        this.closePopover();
        run();
      };
    };
    if (p.connectionState() === 'unauthorized') button('Connect', () => p.connect(), true);
    else if (prog.conflicts) button(`Resolve ${plural(prog.conflicts, 'conflict')}`, () => p.resolveConflicts(), true);
    else if (prog.stuck.length) button('Fix sync errors', () => void p.engine.fixSyncErrors(), true);
    else button('Sync now', () => void p.syncNow());
    button('Settings', () => p.openSettings());
  }
}

type Action = { icon: string; label: string; busy: string; done: string; run: () => Promise<boolean>; badge?: number };

export class FloatingButton {
  private wrap?: HTMLElement;
  private btn!: HTMLElement;
  private menu?: HTMLElement;
  private off?: () => void;
  private sig = '';

  constructor(private plugin: Nimbus) {}

  private root(): HTMLElement | null {
    return this.plugin.app.workspace.containerEl.querySelector<HTMLElement>('.workspace-split.mod-root');
  }

  mount() {
    const s = this.plugin.settings;
    const root = this.root();
    if (!root || !s.realtimeEnabled || !s.fabEnabled) {
      this.destroy();
      return;
    }
    if (!this.wrap || !root.contains(this.wrap)) {
      this.destroy();
      this.wrap = root.createDiv({ cls: 'nimbus-fab-wrap' });
      this.btn = this.wrap.createEl('button', { cls: 'nimbus-fab' });
      this.btn.onclick = () => (this.menu ? this.close() : this.open());
      this.drag(this.wrap);
    }
    this.wrap.toggleClass('is-mobile', Platform.isMobile);
    this.place();
    this.render();
  }

  destroy() {
    this.close();
    this.wrap?.remove();
    this.wrap = undefined;
    this.sig = '';
  }

  private place() {
    if (!this.wrap) return;
    const raw = this.plugin.settings.fabPos?.y;
    const y = raw == null || raw > 1 ? 1 : Math.max(0, raw);
    const s = this.plugin.settings;
    this.wrap.dataset.side = s.fabSide;
    this.wrap.toggleClass('is-above-bar', s.barEnabled && s.widgetAnchor === `bottom-${s.fabSide}`);
    this.wrap.dataset.open = y < 0.5 ? 'down' : 'up';
    const root = this.root();
    this.wrap.setCssProps({ '--nimbus-fab-y': `${y * 100}%`, '--nimbus-bottom': `${root ? insets(root).bottom : 0}px` });
  }

  render() {
    if (!this.wrap) return;
    const st = this.plugin.status();
    const issues = this.plugin.attentionCount();
    const sig = [st.tone, st.icon, issues, !!this.menu].join('|');
    if (sig === this.sig) return;
    this.sig = sig;
    this.btn.empty();
    this.btn.dataset.tone = st.tone === 'warn' ? 'warn' : st.tone === 'offline' ? 'offline' : 'accent';
    const ic = this.btn.createSpan({ cls: 'nimbus-ic' + (st.spin && !this.menu ? ' nimbus-spin' : '') });
    setIcon(ic, this.menu ? 'nimbus-x' : st.tone === 'ok' ? 'nimbus-cloud' : st.icon);
    if (issues && !this.menu) this.btn.createSpan({ cls: 'nimbus-badge', text: String(issues) });
    this.btn.setAttr('aria-label', this.menu ? 'Close Nimbus menu' : `Nimbus. ${st.label}`);
    this.btn.setAttr('aria-expanded', String(!!this.menu));
  }

  private close() {
    this.off?.();
    this.off = undefined;
    this.menu?.remove();
    this.menu = undefined;
    this.render();
  }

  private open() {
    if (!this.wrap) return;
    const p = this.plugin;
    const issues = p.attentionCount();
    const actions: Action[] = [
      { icon: 'nimbus-sync', label: 'Sync now', busy: 'Syncing', done: 'Synced', run: () => p.syncNow() },
      { icon: 'nimbus-backup', label: 'Back up now', busy: 'Backing up', done: 'Backed up', run: () => p.backUpAndTell() },
      { icon: 'nimbus-dashboard', label: 'Open dashboard', busy: 'Opening', done: 'Opened', run: () => { p.openDashboard(); return Promise.resolve(true); } },
    ];
    if (issues) actions.unshift({ icon: 'nimbus-fix', label: 'Fix sync errors', busy: 'Fixing', done: 'Fixed', badge: issues, run: async () => {
      if (p.syncProgress().stuck.length && !(await p.engine.fixSyncErrors()).fixed) return false;
      p.resolveConflicts();
      return true;
    } });
    this.menu = this.wrap.createDiv({ cls: 'nimbus-fab-menu' });
    actions.forEach((a) => this.item(this.menu as HTMLElement, a));
    this.off = onOutside(() => this.menu, this.btn, () => this.close());
    this.render();
  }

  private item(menu: HTMLElement, a: Action) {
    const el = menu.createEl('button', { cls: 'nimbus-fab-item' });
    const ic = tile(el, a.icon, a.badge ? 'warn' : 'accent');
    const label = el.createSpan({ text: a.label });
    if (a.badge) el.createSpan({ cls: 'nimbus-badge', text: String(a.badge) });
    const show = (icon: string, text: string, spin = false) => {
      setIcon(ic, icon);
      ic.toggleClass('nimbus-spin', spin);
      label.setText(text);
    };
    let busy = false;
    el.onclick = async () => {
      if (busy) return;
      busy = true;
      show('nimbus-spinner', a.busy, true);
      const [ok] = await Promise.all([
        a.run().catch((e) => { console.error('[Nimbus]', a.label, e); return false; }),
        new Promise((r) => window.setTimeout(r, 600)),
      ]);
      show(ok ? 'nimbus-check' : 'nimbus-warning', ok ? a.done : 'Did not finish');
      window.setTimeout(() => {
        show(a.icon, a.label);
        busy = false;
      }, 1600);
    };
  }

  private drag(wrap: HTMLElement) {
    makeDraggable(this.btn, {
      start: () => {
        this.close();
        wrap.addClass('is-dragging');
      },
      move: (x, y) => {
        const c = this.root()?.getBoundingClientRect();
        if (!c) return;
        const clamp = (v: number, max: number) => Math.max(8, Math.min(v, max - 8));
        wrap.setCssProps({ '--nimbus-x': `${clamp(x - c.left, c.width - wrap.offsetWidth)}px`, '--nimbus-y': `${clamp(y - c.top, c.height - wrap.offsetHeight)}px` });
      },
      end: () => {
        const c = this.root()?.getBoundingClientRect();
        const r = wrap.getBoundingClientRect();
        wrap.removeClass('is-dragging');
        if (!c) return;
        const s = this.plugin.settings;
        s.fabSide = r.left + r.width / 2 < c.left + c.width / 2 ? 'left' : 'right';
        s.fabPos = { x: 0, y: Math.max(0, Math.min((r.top - c.top) / Math.max(1, c.height), 1)) };
        void this.plugin.saveSettings();
        this.place();
      },
    });
  }
}
