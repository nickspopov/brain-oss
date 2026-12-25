// CodeMirror 6 editor: markdown, line wrapping, edit history, search.
// Loaded lazily (React.lazy) so that reading doesn't pull in the editor code. CodeMirror's styles
// are attached via adoptedStyleSheets, which CSP `default-src 'self'` doesn't forbid. In the document
// style-mod would insert a <style> itself, which CSP blocks; the plugin in vite.config.ts fixes that.
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { useEffect, useRef } from 'react';

export interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  label: string;
  /** Ctrl/Cmd+S. */
  onSave?: () => void;
  /**
   * Files dropped on or pasted into the editor: the text it resolves to (links to the uploaded files) is inserted at
   * the cursor once it is ready; the drop point becomes the cursor first.
   */
  onFiles?: (files: File[]) => Promise<string | null>;
}

/** The editor on the design tokens (spec §3): code face, raised surface, the accent for the cursor and selection. */
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', backgroundColor: 'var(--bg-raised)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { font: 'var(--t-code)' },
  '.cm-content': { padding: 'var(--s2) 0', caretColor: 'var(--text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '.cm-gutters': { backgroundColor: 'var(--bg-sunken)', color: 'var(--text-3)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'var(--fill-hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--fill-active)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--fill-accent)' },
  '.cm-panels': { backgroundColor: 'var(--bg-overlay)', color: 'var(--text)' },
});

/** Syntax colours, tokens only: basicSetup's own fixed colours are for a light page (`##` was 1.66:1 on the dark one). */
export const SYNTAX = [
  { tag: [t.meta, t.contentSeparator, t.labelName, t.comment], color: 'var(--text-2)' },
  { tag: [t.url, t.keyword, t.atom, t.typeName, t.className, t.propertyName], color: 'var(--accent)' },
  { tag: [t.string, t.literal], color: 'var(--ok)' },
  { tag: [t.escape, t.regexp, t.invalid], color: 'var(--err)' },
  { tag: t.heading, fontWeight: 'bold', textDecoration: 'underline' },
  { tag: t.link, textDecoration: 'underline' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
];

/** The sticky action bar (`.edit-bar`) covers the top of the page: the cursor is kept below it. */
const underBar = EditorView.scrollMargins.of((v) => ({ top: v.dom.closest('.editp')?.querySelector<HTMLElement>('.edit-bar')?.offsetHeight ?? 0 }));

export default function CodeEditor({ value, onChange, label, onSave, onFiles }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Latest callbacks without recreating the editor.
  const cb = useRef({ onChange, onSave, onFiles });
  cb.current = { onChange, onSave, onFiles };

  /** Hands files to `onFiles` (true: the event is handled) and inserts its text at the cursor when it arrives. */
  const takeFiles = (v: EditorView, list: FileList | undefined | null): boolean => {
    const files = Array.from(list ?? []);
    const handler = cb.current.onFiles;
    if (files.length === 0 || !handler) return false;
    void handler(files).then((text) => {
      if (!text || view.current !== v) return;
      const at = v.state.selection.main.head;
      v.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length } });
    });
    return true;
  };

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          markdown(),
          EditorView.lineWrapping,
          theme,
          syntaxHighlighting(HighlightStyle.define(SYNTAX)),
          underBar,
          EditorView.contentAttributes.of({ 'aria-label': label, 'aria-multiline': 'true' }),
          EditorView.domEventHandlers({
            drop: (e, v) => {
              if (!e.dataTransfer?.files.length || !cb.current.onFiles) return false;
              e.preventDefault();
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos !== null) v.dispatch({ selection: { anchor: pos } });
              return takeFiles(v, e.dataTransfer.files);
            },
            paste: (e, v) => {
              if (!e.clipboardData?.files.length || !cb.current.onFiles) return false;
              e.preventDefault();
              return takeFiles(v, e.clipboardData.files);
            },
            keydown: (e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && cb.current.onSave) {
                e.preventDefault();
                cb.current.onSave();
                return true;
              }
              return false;
            },
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) cb.current.onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    // The on-screen keyboard took part of the page: the cursor may be behind it.
    const vv = window.visualViewport;
    const reveal = () => requestAnimationFrame(() => view.current === v && v.hasFocus && v.dispatch({ effects: EditorView.scrollIntoView(v.state.selection.main.head) }));
    vv?.addEventListener('resize', reveal);
    return () => {
      vv?.removeEventListener('resize', reveal);
      v.destroy();
      view.current = null;
    };
    // The editor is created once; external value changes are handled in the effect below.
  }, []);

  // The value was changed from outside (e.g. "take the current version" after a conflict).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  return <div ref={host} data-testid="code-editor" className="cm-host" />;
}
