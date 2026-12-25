import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import type * as Y from 'yjs';
import { yCollab, ySyncAnnotation, ySyncFacet, yUndoManagerKeymap } from 'y-codemirror.next';
import type { YEngine, YHost } from './ydoc';
import type { AnyClientMessage } from '@shared/protocol';

const yCompartment = new Compartment();

export function viewPath(view: EditorView): string | null {
  return view.state.field(editorInfoField, false)?.file?.path ?? null;
}

export function yEditorExtension(report: (view: EditorView, path: string | null) => void, gone: (view: EditorView) => void): Extension {
  const noRemoteHistory = EditorState.transactionExtender.of((tr) =>
    tr.annotation(ySyncAnnotation) ? { annotations: Transaction.addToHistory.of(false) } : null);
  const tracker = ViewPlugin.define((view) => {
    let path = viewPath(view);
    window.setTimeout(() => report(view, path), 0);
    return {
      update(update) {
        const next = viewPath(update.view);
        if (next === path) return;
        path = next;
        window.setTimeout(() => report(update.view, next), 0);
      },
      destroy() {
        window.setTimeout(() => gone(view), 0);
      },
    };
  });
  return [yCompartment.of([]), noRemoteHistory, tracker];
}

export function quietReplace(view: EditorView, text: string): void {
  const cur = view.state.doc.toString();
  if (cur === text) return;
  let pre = 0;
  const max = Math.min(cur.length, text.length);
  while (pre < max && cur.charCodeAt(pre) === text.charCodeAt(pre)) pre += 1;
  let suf = 0;
  while (suf < max - pre && cur.charCodeAt(cur.length - 1 - suf) === text.charCodeAt(text.length - 1 - suf)) suf += 1;
  view.dispatch({
    changes: { from: pre, to: cur.length - suf, insert: text.slice(pre, text.length - suf) },
    annotations: Transaction.addToHistory.of(false),
  });
}

export function editorHost(opts: {
  engine: YEngine;
  send: (msg: AnyClientMessage) => void;
  ready: () => boolean;
  inScope: (path: string) => boolean;
  changed?: () => void;
}): YHost<EditorView> {
  return {
    engine: opts.engine,
    send: opts.send,
    ready: opts.ready,
    inScope: opts.inScope,
    changed: opts.changed,
    viewPath,
    viewText: (view) => view.state.doc.toString(),
    setText: (view, text) => quietReplace(view, text),
    attach: (view: EditorView, text: Y.Text, undo: Y.UndoManager) => {
      view.dispatch({ effects: yCompartment.reconfigure([Prec.highest(keymap.of(yUndoManagerKeymap)), yCollab(text, null, { undoManager: undo })]) });
      return view.state.facet(ySyncFacet);
    },
    detach: (view) => {
      try {
        view.dispatch({ effects: yCompartment.reconfigure([]) });
      } catch (e) {
        console.debug('[Nimbus] editor already closed', e);
      }
    },
  };
}
