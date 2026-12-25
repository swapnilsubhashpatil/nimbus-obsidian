export type TourStep = { target: () => HTMLElement | null; title: string; body: string };

const PAD = 6;
const GAP = 12;

export class SpotlightTour {
  private root?: HTMLElement;
  private hole?: HTMLElement;
  private card?: HTMLElement;
  private index = 0;
  private frame = 0;
  private returnFocus: Element | null = null;
  private onKey = (e: KeyboardEvent) => this.key(e);
  private onMove = () => this.schedule();

  constructor(private steps: TourStep[], private onEnd: (finished: boolean) => void) {}

  get active(): boolean {
    return !!this.root;
  }

  start() {
    if (this.root || !this.steps.length) return;
    this.returnFocus = activeDocument.activeElement;
    this.root = activeDocument.body.createDiv({ cls: 'nimbus-tour' });
    this.hole = this.root.createDiv({ cls: 'nimbus-tour-hole' });
    this.card = this.root.createDiv({ cls: 'nimbus-tour-card' });
    this.card.setAttr('role', 'dialog');
    this.card.setAttr('aria-modal', 'true');
    this.card.setAttr('aria-live', 'polite');
    this.card.tabIndex = -1;
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('resize', this.onMove);
    activeDocument.addEventListener('scroll', this.onMove, true);
    this.show(0);
  }

  stop(finished = false) {
    if (!this.root) return;
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('resize', this.onMove);
    activeDocument.removeEventListener('scroll', this.onMove, true);
    window.cancelAnimationFrame(this.frame);
    this.root.remove();
    this.root = this.hole = this.card = undefined;
    if (this.returnFocus?.instanceOf(HTMLElement) && this.returnFocus.isConnected) this.returnFocus.focus();
    this.onEnd(finished);
  }

  private show(i: number) {
    const card = this.card;
    if (!card) return;
    this.index = i;
    const step = this.steps[i];
    const last = i === this.steps.length - 1;
    card.empty();
    card.setAttr('aria-label', step.title);
    card.createDiv({ cls: 'nimbus-tour-title', text: step.title });
    card.createDiv({ cls: 'nimbus-tour-body', text: step.body });
    const foot = card.createDiv({ cls: 'nimbus-tour-foot' });
    if (!last) foot.createEl('button', { cls: 'nimbus-tour-skip', text: 'Skip tour' }).onclick = () => this.stop(false);
    foot.createSpan({ cls: 'nimbus-tour-count', text: `${i + 1} of ${this.steps.length}` });
    if (i > 0) foot.createEl('button', { text: 'Back' }).onclick = () => this.show(i - 1);
    const next = foot.createEl('button', { cls: 'mod-cta', text: last ? 'Done' : 'Next' });
    next.onclick = () => (last ? this.stop(true) : this.show(i + 1));
    step.target()?.scrollIntoView({ block: 'center', behavior: 'auto' });
    this.schedule();
    window.setTimeout(() => next.focus(), 0);
  }

  private schedule() {
    window.cancelAnimationFrame(this.frame);
    this.frame = window.requestAnimationFrame(() => this.place());
  }

  private place() {
    const { root, hole, card } = this;
    if (!root || !hole || !card) return;
    const target = this.steps[this.index].target();
    if (target && !target.isConnected) { this.stop(false); return; }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cw = Math.min(320, vw - 24);
    card.setCssStyles({ width: `${cw}px` });
    const ch = card.offsetHeight;
    if (!target) {
      root.addClass('no-target');
      card.setCssStyles({ left: `${(vw - cw) / 2}px`, top: `${Math.max(12, (vh - ch) / 2)}px` });
      return;
    }
    root.removeClass('no-target');
    const r = target.getBoundingClientRect();
    const top = Math.max(4, r.top - PAD);
    const bottom = Math.min(vh - 4, r.bottom + PAD);
    hole.setCssStyles({
      left: `${Math.max(4, r.left - PAD)}px`,
      top: `${top}px`,
      width: `${Math.min(vw - 8, r.width + PAD * 2)}px`,
      height: `${Math.max(0, bottom - top)}px`,
    });
    let y: number;
    if (vh - bottom >= ch + GAP) y = bottom + GAP;
    else if (top >= ch + GAP) y = top - GAP - ch;
    else y = Math.max(12, vh - ch - 12);
    const x = Math.max(12, Math.min(r.left, vw - cw - 12));
    card.setCssStyles({ left: `${x}px`, top: `${y}px` });
  }

  private key(e: KeyboardEvent) {
    const card = this.card;
    if (!card) return;
    if (e.key === 'Escape') this.stop(false);
    else if (e.key === 'ArrowRight') {
      if (this.index < this.steps.length - 1) this.show(this.index + 1);
    } else if (e.key === 'ArrowLeft') {
      if (this.index > 0) this.show(this.index - 1);
    } else if (e.key === 'Tab') {
      const buttons = Array.from(card.querySelectorAll('button'));
      if (!buttons.length) return;
      const at = buttons.indexOf(activeDocument.activeElement as HTMLButtonElement);
      const next = e.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
      buttons[next].focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (!card.contains(activeDocument.activeElement)) return;
      (activeDocument.activeElement as HTMLElement).click();
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}
