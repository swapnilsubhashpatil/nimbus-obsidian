import { App, Modal, Platform, setIcon } from 'obsidian';
import { plural } from '../format';
import { DmpCtor } from '../sync/merge';

type Choice = 'mine' | 'theirs' | 'both';
type Segment =
  | { kind: 'same'; text: string }
  | { kind: 'change'; mine: string; theirs: string; choice: Choice | null };
type Selection = 'mine' | 'theirs' | 'both' | 'custom';

function lineDiff(a: string, b: string): [number, string][] {
  const dmp = new DmpCtor();
  try {
    const packed = dmp.diff_linesToChars_(a, b);
    const diffs = dmp.diff_main(packed.chars1, packed.chars2, false);
    dmp.diff_charsToLines_(diffs, packed.lineArray);
    return diffs;
  } catch {
    const diffs = dmp.diff_main(a, b);
    dmp.diff_cleanupSemantic(diffs);
    return diffs;
  }
}

function buildSegments(mine: string, theirs: string): Segment[] {
  const diffs = lineDiff(mine, theirs);
  const segs: Segment[] = [];
  let i = 0;
  while (i < diffs.length) {
    if (diffs[i][0] === 0) {
      segs.push({ kind: 'same', text: diffs[i][1] });
      i += 1;
      continue;
    }
    let mineT = '';
    let theirsT = '';
    while (i < diffs.length && diffs[i][0] !== 0) {
      if (diffs[i][0] === -1) mineT += diffs[i][1];
      else theirsT += diffs[i][1];
      i += 1;
    }
    segs.push({ kind: 'change', mine: mineT, theirs: theirsT, choice: null });
  }
  return segs;
}

function assemble(segs: Segment[]): string {
  return segs
    .map((s) => {
      if (s.kind === 'same') return s.text;
      if (s.choice === 'mine') return s.mine;
      if (s.choice === 'theirs') return s.theirs;
      return s.mine + s.theirs;
    })
    .join('');
}

function summarize(mine: string, theirs: string, side: 'mine' | 'theirs'): string {
  const dmp = new DmpCtor();
  const diffs = dmp.diff_main(side === 'mine' ? theirs : mine, side === 'mine' ? mine : theirs);
  let added = 0;
  let removed = 0;
  for (const [op, text] of diffs) {
    const n = text.replace(/\s+/g, ' ').trim().length;
    if (!n) continue;
    if (op === 1) added += n;
    else if (op === -1) removed += n;
  }
  if (!added && !removed) return 'Same text';
  const parts: string[] = [];
  if (added) parts.push(`Has ${plural(added, 'character')} the other text does not have.`);
  if (removed) parts.push(`Leaves out ${plural(removed, 'character')} from ${side === 'mine' ? 'the other' : 'this'} device.`);
  return parts.join(' ');
}

function renderPane(el: HTMLElement, mine: string, theirs: string, side: 'mine' | 'theirs') {
  const dmp = new DmpCtor();
  const diffs = dmp.diff_main(mine, theirs);
  dmp.diff_cleanupSemantic(diffs);
  const pre = el.createEl('pre', { cls: 'nimbus-cm-pane-text' });
  let printed = false;
  for (const [op, text] of diffs) {
    if (!text) continue;
    if (op === 0) {
      pre.createSpan({ text });
      printed = true;
    } else if (op === -1 && side === 'mine') {
      pre.createSpan({ cls: 'nimbus-cm-del', text });
      printed = true;
    } else if (op === 1 && side === 'theirs') {
      pre.createSpan({ cls: 'nimbus-cm-add', text });
      printed = true;
    }
  }
  if (!printed) pre.createSpan({ cls: 'nimbus-cm-empty', text: '(nothing on this side)' });
}

export class MergeConflictModal extends Modal {
  private segs: Segment[];
  private decided = false;
  private picked: Selection = 'both';
  private reviewing = false;
  private optionsEl!: HTMLElement;
  private reviewEl!: HTMLElement;
  private confirmBtn!: HTMLButtonElement;
  private reviewToggle!: HTMLButtonElement;

  constructor(
    app: App,
    private path: string,
    private mine: string,
    private theirs: string,
    private remaining: number,
    private handlers: {
      onKeepMine: () => void;
      onKeepTheirs: () => void;
      onMerge: (text: string, lossless: boolean) => void;
      onDismissed: () => void;
    },
  ) {
    super(app);
    this.segs = buildSegments(mine, theirs);
  }

  update(mine: string, theirs: string) {
    if (mine === this.mine && theirs === this.theirs) return;
    this.mine = mine;
    this.theirs = theirs;
    const prev = this.segs;
    this.segs = buildSegments(mine, theirs);
    for (const seg of this.segs) {
      if (seg.kind !== 'change') continue;
      const match = prev.find((p) => p.kind === 'change' && p.mine === seg.mine && p.theirs === seg.theirs);
      if (match && match.kind === 'change') seg.choice = match.choice;
    }
    if (!this.optionsEl) return;
    this.renderOptions();
    if (this.reviewing) this.renderReview();
    this.updateConfirm();
  }

  onOpen() {
    const { contentEl, modalEl } = this;
    modalEl.addClass('nimbus-cm-modal');
    if (Platform.isMobile) modalEl.addClass('is-mobile');
    contentEl.empty();
    this.scope.register([], 'Escape', (e) => { e.preventDefault(); });

    const head = contentEl.createDiv({ cls: 'nimbus-cm-head' });
    const titleRow = head.createDiv({ cls: 'nimbus-cm-titlerow' });
    titleRow.createDiv({ cls: 'nimbus-cm-title', text: 'Edited in two places' });
    if (this.remaining > 0) titleRow.createDiv({ cls: 'nimbus-cm-more', text: `${this.remaining} more` });
    head.createDiv({ cls: 'nimbus-cm-path', text: this.path });
    head.createDiv({
      cls: 'nimbus-cm-sub',
      text: 'This note was changed on two devices at the same time. Choose which text to keep. Nimbus saves a copy of the text you do not keep.',
    });

    this.optionsEl = contentEl.createDiv({ cls: 'nimbus-cm-options' });
    this.renderOptions();

    this.reviewEl = contentEl.createDiv({ cls: 'nimbus-cm-review' });
    this.reviewEl.hide();

    const foot = contentEl.createDiv({ cls: 'nimbus-cm-foot' });
    this.reviewToggle = foot.createEl('button', { cls: 'nimbus-cm-linkbtn', text: 'Choose line by line' });
    this.reviewToggle.onclick = () => this.toggleReview();
    this.confirmBtn = foot.createEl('button', { cls: 'mod-cta nimbus-cm-confirm', text: 'Confirm' });
    this.confirmBtn.onclick = () => this.confirm();
    this.updateConfirm();
  }

  private renderOptions() {
    this.optionsEl.empty();
    this.option('mine', 'Keep the text from this device', summarize(this.mine, this.theirs, 'mine'));
    this.option('theirs', 'Keep the text from the other device', summarize(this.mine, this.theirs, 'theirs'));
    this.option('both', 'Keep both', 'This device first, then the other');
  }

  private option(value: Selection, title: string, meta: string) {
    const btn = this.optionsEl.createEl('button', { cls: 'nimbus-cm-opt' + (this.picked === value ? ' is-selected' : '') });
    btn.setAttr('role', 'radio');
    btn.setAttr('aria-checked', String(this.picked === value));
    const dot = btn.createSpan({ cls: 'nimbus-cm-optdot' });
    if (this.picked === value) setIcon(dot, 'nimbus-check');
    const body = btn.createDiv({ cls: 'nimbus-cm-optbody' });
    body.createDiv({ cls: 'nimbus-cm-opttitle', text: title });
    body.createDiv({ cls: 'nimbus-cm-optmeta', text: meta });
    btn.onclick = () => {
      this.picked = value;
      this.reviewing = false;
      this.reviewEl.hide();
      this.reviewToggle.setText('Choose line by line');
      this.renderOptions();
      this.updateConfirm();
    };
  }

  private toggleReview() {
    this.reviewing = !this.reviewing;
    this.reviewToggle.setText(this.reviewing ? 'Hide changes' : 'Choose line by line');
    this.reviewEl.toggle(this.reviewing);
    if (this.reviewing) {
      this.picked = 'custom';
      this.renderOptions();
      this.renderReview();
    } else {
      this.picked = 'both';
      this.renderOptions();
    }
    this.updateConfirm();
  }

  private renderReview() {
    this.reviewEl.empty();
    const body = this.reviewEl.createDiv({ cls: 'nimbus-cm-body' });
    this.segs.forEach((seg, idx) => {
      if (seg.kind === 'same') {
        const txt = seg.text.replace(/\n+$/, '');
        if (!txt.trim()) return;
        const lines = txt.split('\n');
        const shown = lines.length > 6 ? [...lines.slice(0, 3), `${lines.length - 6} unchanged lines`, ...lines.slice(-3)] : lines;
        body.createDiv({ cls: 'nimbus-cm-same', text: shown.join('\n') });
        return;
      }
      const card = body.createDiv({ cls: 'nimbus-cm-card' + (seg.choice ? ' is-resolved' : '') });
      const tabs = card.createDiv({ cls: 'nimbus-cm-tabs' });
      const mk = (choice: Choice, label: string) => {
        const b = tabs.createEl('button', { cls: 'nimbus-cm-tab' + (seg.choice === choice ? ' active' : ''), text: label });
        b.onclick = () => { seg.choice = choice; void idx; this.renderReview(); this.updateConfirm(); };
      };
      mk('mine', 'This device');
      mk('theirs', 'Other device');
      mk('both', 'Both');
      const cols = card.createDiv({ cls: 'nimbus-cm-cols' });
      const mineCol = cols.createDiv({ cls: 'nimbus-cm-col' + (seg.choice === 'mine' || seg.choice === 'both' ? ' picked' : '') });
      mineCol.createDiv({ cls: 'nimbus-cm-collabel', text: 'This device' });
      renderPane(mineCol, seg.mine, seg.theirs, 'mine');
      const theirsCol = cols.createDiv({ cls: 'nimbus-cm-col' + (seg.choice === 'theirs' || seg.choice === 'both' ? ' picked' : '') });
      theirsCol.createDiv({ cls: 'nimbus-cm-collabel', text: 'Other device' });
      renderPane(theirsCol, seg.mine, seg.theirs, 'theirs');
    });
  }

  private customReady(): boolean {
    const total = this.segs.filter((s) => s.kind === 'change').length;
    const chosen = this.segs.filter((s) => s.kind === 'change' && s.choice !== null).length;
    return chosen >= total;
  }

  private updateConfirm() {
    if (this.picked === 'custom') {
      const total = this.segs.filter((s) => s.kind === 'change').length;
      const chosen = this.segs.filter((s) => s.kind === 'change' && s.choice !== null).length;
      this.confirmBtn.setText(this.customReady() ? 'Confirm' : `Choose ${total - chosen} more`);
      this.confirmBtn.disabled = !this.customReady();
    } else {
      this.confirmBtn.setText('Confirm');
      this.confirmBtn.disabled = false;
    }
    this.confirmBtn.toggleClass('is-disabled', this.confirmBtn.disabled);
  }

  private confirm() {
    if (this.confirmBtn.disabled) return;
    this.decided = true;
    if (this.picked === 'mine') this.handlers.onKeepMine();
    else if (this.picked === 'theirs') this.handlers.onKeepTheirs();
    else if (this.picked === 'both') this.handlers.onMerge(this.mine === this.theirs ? this.mine : this.mine + this.theirs, true);
    else this.handlers.onMerge(assemble(this.segs), false);
    this.close();
  }

  onClose() {
    this.contentEl.empty();
    if (!this.decided) this.handlers.onDismissed();
  }
}
