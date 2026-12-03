// Document editor: CodeMirror 6 with a preview, saving with `expected_rev`,
// the conflict screen. The same screen creates a new document (`expected_rev: 0`).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import type { WriteOut } from '../api/types';
import { BTN, BTN_PRIMARY, ConflictView, Editor, ProposedNote, WriteError } from '../components/edit';
import { Markdown } from '../components/Markdown';
import { NotFound } from '../ui/InlineError';
import { Skeleton } from '../ui/Skeleton';
import { useTopBar } from '../ui/TopBar';
import { baseName } from '../lib/format';
import { docCrumbs } from './read/ReadPage';
import '../pages/read/read.css';
import { asConflict, invalidateSpace, joinPath, pathProblem, requestIdFor, type Conflict } from '../lib/edit';
import { splitFrontmatter } from '../lib/frontmatter';
import { routes } from '../lib/routes';
import { useSession } from '../session';
import { UI_MAX_BYTES } from './DocPage';
import { tx } from '../i18n';

interface Draft {
  text: string;
  /** The revision the edit started from; 0 means a new document. */
  baseRev: number;
}

/** Editing an existing document: `/s/{space}/edit/{path…}`. */
export function EditPage() {
  const params = useParams();
  const space = params.space ?? '';
  const path = params['*'] ?? '';
  const q = useQuery({
    queryKey: ['read', space, path, 'head', 'edit'],
    queryFn: () => api.read({ space, path, format: 'full', max_bytes: UI_MAX_BYTES }),
    // While the editor is open, the base of the edit must not change by itself.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    // Every time the editor opens it starts from the head, not from last time's cache.
    gcTime: 0,
  });
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const spaceName = spaces.data?.spaces.find((s) => s.slug === space)?.name;
  const title = q.data ? q.data.doc.title || baseName(q.data.doc.path) : baseName(path);
  useTopBar({ crumbs: docCrumbs(space, spaceName, path, title, tx.shell.edit), title: tx.shell.edit, back: routes.doc(space, path) }, [space, path, title, spaceName]);
  if (q.isPending) return <Skeleton rows={6} label={tx.common.loading} />;
  if (q.isError) return <NotFound />;
  const { doc } = q.data;
  if (doc.kind !== 'text') {
    return <Refusal space={space} path={path} text={tx.editPage.isFile} />;
  }
  if (q.data.truncated) {
    return <Refusal space={space} path={path} text={tx.editPage.tooLarge} />;
  }
  return <EditorScreen key={`${space}/${path}`} space={space} initialPath={path} initial={{ text: q.data.content ?? '', baseRev: doc.rev }} markdown={doc.mime === 'text/markdown'} />;
}

/** A new document: `/s/{space}/new?folder=` or with a ready path `?path=` (e.g. `AGENTS.md`). */
export function NewDocPage() {
  const { space = '' } = useParams();
  const [search] = useSearchParams();
  const folder = search.get('folder') ?? '';
  // For a folder the path field starts with "folder/"; a ready path is filled in as is.
  const folderPath = joinPath(folder, '');
  const initialPath = search.get('path') ?? (folderPath ? `${folderPath}/` : '');
  return <EditorScreen key={`${space}/new/${initialPath}`} space={space} initialPath={initialPath} initial={{ text: '', baseRev: 0 }} creating />;
}

function Refusal({ space, path, text }: { space: string; path: string; text: string }) {
  return (
    <div className="editp">
      <p role="note" className="note-acc">
        {text}
      </p>
      <Link className={BTN} to={routes.doc(space, path)}>
        {tx.editPage.backToDoc}
      </Link>
    </div>
  );
}

function EditorScreen({
  space,
  initialPath,
  initial,
  creating = false,
  markdown,
}: {
  space: string;
  initialPath: string;
  initial: Draft;
  creating?: boolean;
  markdown?: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const session = useSession();
  const [path, setPath] = useState(initialPath);
  const [draft, setDraft] = useState<Draft>(initial);
  const [saved, setSaved] = useState(initial.text);
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState<'text' | 'preview'>('text');
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [proposed, setProposed] = useState<WriteOut['proposal'] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);
  const dirty = draft.text !== saved || (creating && draft.text !== '');
  const isMarkdown = markdown ?? /\.md$/i.test(path);

  // An unsaved edit isn't lost when the tab is closed.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const save = useMutation({
    mutationFn: (opts: { allowSecret?: boolean }) => {
      const input = {
        space,
        path,
        content: draft.text,
        expected_rev: draft.baseRev,
        message: message.trim() || (creating ? tx.editPage.createMessage(path) : tx.editPage.editMessage(path)),
        ...(opts.allowSecret ? { allow_secret: true } : {}),
      };
      return idFor.run(input, (request_id) => api.write({ ...input, request_id }));
    },
    onSuccess: async (res) => {
      setConflict(null);
      await invalidateSpace(qc, space);
      if (res.status === 'proposed' && res.proposal) {
        setSaved(draft.text);
        setProposed(res.proposal);
        return;
      }
      setSaved(draft.text);
      const to = res.doc?.path ?? path;
      navigate(routes.doc(space, to), { state: { notice: res.unchanged ? tx.editPage.unchanged : tx.editPage.saved(res.doc?.rev ?? '') } });
    },
    onError: (err) => setConflict(asConflict(err)),
  });

  const submit = (allowSecret = false) => {
    if (save.isPending) return;
    const p = pathProblem(path);
    setProblem(p);
    if (p) return;
    setProposed(null);
    save.mutate({ allowSecret });
  };

  const secretBypass =
    save.error instanceof ApiError && save.error.code === 'secret_detected' && session.data?.kind === 'human' && session.data.role === 'superadmin';
  const backTo = creating ? routes.space(space) : routes.doc(space, initialPath);
  const { body } = isMarkdown ? splitFrontmatter(draft.text) : { body: draft.text };

  return (
    <div className="editp">
      <header className="bar">
        <h1 className="display">{creating ? tx.editPage.newDocument : tx.editPage.edit}</h1>
        {!creating && <span className="state mono">{path}</span>}
        {!creating && <span className="state">{tx.editPage.fromRevision(draft.baseRev)}</span>}
        {dirty && <span className="state warn-t">{tx.editPage.unsaved}</span>}
      </header>

      {creating && (
        <label className="path-f">
          <span>{tx.editPage.pathIn(space)}</span>
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder={tx.editPage.pathPlaceholder}
            className="inp mono"
            autoFocus
          />
        </label>
      )}
      {problem && (
        <p role="alert" className="warn-line">
          {problem}
        </p>
      )}

      {conflict ? (
        <ConflictView
          conflict={conflict}
          mine={draft.text}
          docPath={routes.doc(space, path)}
          onKeepMine={conflict.current ? () => (setDraft((d) => ({ ...d, baseRev: conflict.current!.rev })), setConflict(null), save.reset()) : undefined}
          onTakeCurrent={
            conflict.current?.content !== undefined
              ? () => {
                  const cur = conflict.current!;
                  setDraft({ text: cur.content!, baseRev: cur.rev });
                  setSaved(cur.content!);
                  setConflict(null);
                  save.reset();
                }
              : undefined
          }
          onCancel={() => (setConflict(null), save.reset())}
        />
      ) : (
        save.isError && (
          <div className="panelbox">
            <WriteError error={save.error} />
            {secretBypass && (
              <button type="button" className={BTN} onClick={() => submit(true)}>
                {tx.editPage.notSecret}
              </button>
            )}
          </div>
        )
      )}
      {proposed && <ProposedNote proposal={proposed} />}

      <div role="tablist" aria-label={tx.editPage.view} className="seg edit-tabs">
        {(['text', 'preview'] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
          >
            {t === 'text' ? tx.editPage.text : tx.editPage.preview}
          </button>
        ))}
      </div>
      <div className="panes">
        <div className={tab === 'text' ? 'pane' : 'pane off'}>
          <Editor value={draft.text} onChange={(text) => setDraft((d) => ({ ...d, text }))} label={tx.editPage.docText} onSave={() => submit()} />
        </div>
        <section aria-label={tx.editPage.preview} className={tab === 'preview' ? 'pane pv' : 'pane pv off'}>
          {isMarkdown ? <Markdown source={body} env={{ space, docPath: path }} /> : <pre className="mono">{body}</pre>}
        </section>
      </div>

      <form
        className="msg"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="sr-only">{tx.editPage.revisionMessage}</span>
          <input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            maxLength={500}
            placeholder={creating ? tx.editPage.createPlaceholder : tx.editPage.editPlaceholder}
          />
        </label>
        <button type="submit" className={BTN_PRIMARY} disabled={save.isPending || conflict !== null}>
          {save.isPending ? tx.common.saving : tx.common.save}
        </button>
        <Link to={backTo} className={BTN}>
          {dirty ? tx.editPage.discard : tx.common.close}
        </Link>
      </form>
    </div>
  );
}
