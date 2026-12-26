// Document editor: CodeMirror 6 with a preview, saving with `expected_rev`,
// the conflict screen. The same screen creates a new document (`expected_rev: 0`).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import type { WriteOut } from '../api/types';
import { BTN, BTN_DANGER, BTN_PRIMARY, ConflictView, Editor, ProposedNote, WriteError } from '../components/edit';
import { Markdown } from '../components/Markdown';
import { Banner } from '../ui/Banner';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { NotFound } from '../ui/InlineError';
import { Skeleton } from '../ui/Skeleton';
import { useTopBar } from '../ui/TopBar';
import { baseName } from '../lib/format';
import { docCrumbs } from './read/ReadPage';
import '../pages/read/read.css';
import { asConflict, folderOf, invalidateSpace, joinPath, pathProblem, requestIdFor, type Conflict } from '../lib/edit';
import { draftKept, draftsOf, dropDraft, flushDrafts, keepDraft, newDraftKey, type StoredDraft } from '../lib/drafts';
import { formatSize } from '../lib/format';
import { useSpaceNames } from '../lib/names';
import { whenWithClock } from '../lib/time';
import { fileLink, uploadNew } from '../lib/upload';
import { errorText } from '../ui/InlineError';
import { useMaxFileBytes } from './library/DropUpload';
import { splitFrontmatter } from '../lib/frontmatter';
import { notice } from '../lib/notices';
import { routes } from '../lib/routes';
import { useSession } from '../session';
import { UI_MAX_BYTES } from './DocPage';
import { tx } from '../i18n';

interface Edit {
  text: string;
  /** The revision the edit started from; 0 means a new document. */
  baseRev: number;
}

const APPLE = /Mac|iPhone|iPad/.test(navigator.platform);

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
  // Only a failed first load: a failed refetch must not take the editor and its text away.
  if (!q.data) return <NotFound />;
  const { doc } = q.data;
  if (doc.kind !== 'text') {
    return <Refusal space={space} path={path} text={tx.editPage.isFile} />;
  }
  if (q.data.truncated) {
    return <Refusal space={space} path={path} text={tx.editPage.tooLarge} />;
  }
  return (
    <EditorScreen
      key={`${space}/${path}`}
      space={space}
      target={doc.id}
      initialPath={path}
      initial={{ text: q.data.content ?? '', baseRev: doc.rev }}
      markdown={doc.mime === 'text/markdown'}
      writeRoute={q.data.write_route}
    />
  );
}

/** A new document: `/s/{space}/new?folder=` or with a ready path `?path=` (e.g. `AGENTS.md`). */
export function NewDocPage() {
  const { space = '' } = useParams();
  const [search] = useSearchParams();
  const folder = search.get('folder') ?? '';
  // For a folder the path field starts with "folder/"; a ready path is filled in as is.
  const folderPath = joinPath(folder, '');
  const initialPath = search.get('path') ?? (folderPath ? `${folderPath}/` : '');
  return <EditorScreen key={`${space}/new/${initialPath}`} space={space} target={`new:${space}`} initialPath={initialPath} initial={{ text: '', baseRev: 0 }} creating />;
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
  target,
  initialPath,
  initial,
  creating = false,
  markdown,
  writeRoute,
}: {
  space: string;
  initialPath: string;
  initial: Edit;
  /** What a kept draft belongs to: the document's id, or `new:<space>`. */
  target: string;
  creating?: boolean;
  markdown?: boolean;
  /** What a write of this document by the caller does (`read.write_route`); unknown for a new document. */
  writeRoute?: 'commit' | 'propose' | undefined;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const session = useSession();
  const [path, setPath] = useState(initialPath);
  const [draft, setDraft] = useState<Edit>(initial);
  const [saved, setSaved] = useState(initial.text);
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState<'text' | 'preview'>('text');
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [proposed, setProposed] = useState<WriteOut['proposal'] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);
  const dirty = draft.text !== saved;
  const isMarkdown = markdown ?? /\.md$/i.test(path);
  const files = useFileDrop(space, path, writeRoute);

  const spaceName = useSpaceNames()(space);
  const notices = useRef<HTMLDivElement>(null);
  useKeyboardFit();

  // The text is kept in this browser while it is unsaved; what earlier sessions left behind is offered, never applied.
  const [owner] = useState(session.data?.name ?? '');
  const [slot, setSlot] = useState(() => newDraftKey(owner, target));
  const [offers, setOffers] = useState<StoredDraft[]>(() =>
    draftsOf(owner, target).filter((d) => d.text !== initial.text && (!creating || initialPath === '' || initialPath.endsWith('/') || d.path === initialPath)),
  );
  useEffect(() => {
    if (dirty) keepDraft(slot, { ...draft, path, at: Date.now() });
    else dropDraft(slot);
  }, [dirty, draft, path, slot]);
  const offer = offers[0];
  const restore = (d: StoredDraft) => {
    // Text typed before the click stays in its own slot and is offered in turn.
    setOffers([...(dirty ? [{ ...draft, path, at: Date.now(), key: slot }] : []), ...offers.filter((o) => o !== d)]);
    setSlot(d.key);
    setDraft({ text: d.text, baseRev: d.baseRev });
    if (creating) setPath(d.path);
  };

  // Closing the tab: the browser's own question. Leaving inside the app: ours.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);
  /** Leaving is settled (saved, or the user said so); the guard stays registered until the next screen has rendered. */
  const done = useRef(false);
  const blocker = useBlocker(({ currentLocation: from, nextLocation: to }) => {
    const block = dirty && !done.current && to.pathname !== routes.login() && from.pathname + from.search !== to.pathname + to.search;
    if (block) flushDrafts();
    return block;
  });
  /** What the running save compares with when it returns: the user may have typed on, or left. */
  const latest = useRef({ text: draft.text, blocker, mounted: true });
  latest.current = { ...latest.current, text: draft.text, blocker };
  useEffect(() => {
    latest.current.mounted = true;
    return () => void (latest.current.mounted = false);
  }, []);
  // The note above the text says what saving this file does.
  const rules = /^agents\.md$/i.test(path);
  const stay = () => latest.current.blocker.reset?.();

  const save = useMutation({
    mutationFn: ({ text, allowSecret }: { text: string; allowSecret: boolean }) => {
      const input = {
        space,
        path,
        content: text,
        expected_rev: draft.baseRev,
        message: message.trim() || (creating ? tx.editPage.createMessage(path) : tx.editPage.editMessage(path)),
        ...(rules ? { rules_reviewed: true as const } : {}),
        ...(allowSecret ? { allow_secret: true } : {}),
      };
      return idFor.run(input, (request_id) => api.write({ ...input, request_id }));
    },
    onSuccess: async (res, { text }) => {
      setConflict(null);
      await invalidateSpace(qc, space);
      setSaved(text);
      const typedOn = latest.current.text !== text;
      if (!typedOn) dropDraft(slot);
      if (!latest.current.mounted) return;
      const proposal = res.status === 'proposed' ? res.proposal : undefined;
      if (proposal) setProposed(proposal);
      else if (typedOn) setDraft((d) => ({ ...d, baseRev: res.doc?.rev ?? d.baseRev }));
      if (proposal || typedOn) return stay();
      done.current = true;
      if (latest.current.blocker.state === 'blocked') return latest.current.blocker.proceed();
      const to = res.doc?.path ?? path;
      navigate(routes.doc(space, to), { state: res.unchanged ? notice('unchanged') : notice('saved', res.doc?.rev) });
    },
    onError: (err) => {
      setConflict(asConflict(err));
      stay();
    },
  });

  const submit = (allowSecret = false) => {
    if (save.isPending || conflict) return;
    const p = pathProblem(path);
    setProblem(p);
    if (p) return stay();
    setProposed(null);
    save.mutate({ text: draft.text, allowSecret });
  };

  // ⌘S / Ctrl+S from anywhere on the page; inside the text CodeMirror has already handled it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      submit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Save is pressed anywhere in a long text; its answer is at the top.
  useEffect(() => {
    if (problem || conflict || save.isError || proposed) notices.current?.scrollIntoView?.({ block: 'start' });
  }, [problem, conflict, save.isError, proposed]);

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
      </header>

      <form
        className="edit-bar"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          aria-label={tx.editPage.revisionMessage}
          className="inp"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          maxLength={500}
          placeholder={creating ? tx.editPage.createPlaceholder : tx.editPage.editPlaceholder}
        />
        <span role="status" className={dirty && !save.isPending ? 'state warn-t' : 'state'}>
          {save.isPending ? tx.common.saving : dirty ? tx.editPage.unsaved : creating ? '' : tx.editPage.savedState}
        </span>
        <span className="kbd" aria-hidden="true">
          {tx.editPage.saveKeys(APPLE)}
        </span>
        <Link to={backTo} className={BTN}>
          {tx.common.close}
        </Link>
        <button type="submit" className={BTN_PRIMARY} disabled={save.isPending || conflict !== null}>
          {tx.common.save}
        </button>
      </form>

      {offer && (
        <Banner
          action={
            <span className="row">
              <button type="button" className={BTN_PRIMARY} onClick={() => restore(offer)}>
                {tx.editPage.restore}
              </button>
              <button type="button" className={BTN} onClick={() => (dropDraft(offer.key), setOffers(offers.slice(1)))}>
                {tx.editPage.discard}
              </button>
            </span>
          }
        >
          {creating && offer.path ? tx.editPage.restorePathText(offer.path, whenWithClock(offer.at)) : tx.editPage.restoreText(whenWithClock(offer.at))}
          {offer.baseRev < initial.baseRev && ` ${tx.editPage.draftBehind(offer.baseRev, initial.baseRev)}`}
        </Banner>
      )}

      {creating && (
        <label className="path-f">
          <span title={spaceName === space ? undefined : space}>{tx.editPage.pathIn(spaceName)}</span>
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder={tx.editPage.pathPlaceholder}
            className="inp mono"
            autoFocus
          />
        </label>
      )}
      {rules && (
        <p role="note" className="note-acc">
          {tx.editPage.rulesNote}
        </p>
      )}
      <div ref={notices} className="notices">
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
      </div>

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
          <Editor value={draft.text} onChange={(text) => setDraft((d) => ({ ...d, text }))} label={tx.editPage.docText} onSave={() => submit()} onFiles={files.onFiles} />
        </div>
        <section aria-label={tx.editPage.preview} className={tab === 'preview' ? 'pane pv' : 'pane pv off'}>
          {/* Rendered, the frontmatter would be missing from what saving puts in force. */}
          {isMarkdown && !rules ? <Markdown source={body} env={{ space, docPath: path }} /> : <pre className="mono">{rules ? draft.text : body}</pre>}
        </section>
      </div>

      <div className="file-drop" role="status">
        <p className="dim">{writeRoute === 'propose' ? tx.media.needsDirect : tx.media.editorNote}</p>
        {files.lines.map((l, i) => (
          <p key={i} className={l.bad ? 'warn-t' : 'dim'}>
            {l.text}
          </p>
        ))}
      </div>

      {blocker.state === 'blocked' && (
        <ConfirmDialog
          title={tx.editPage.leaveTitle}
          onCancel={stay}
          actions={
            <>
              <button type="button" className={BTN} onClick={stay}>
                {tx.editPage.stay}
              </button>
              {!conflict && (
                <button type="button" className={BTN_PRIMARY} disabled={save.isPending} onClick={() => submit()}>
                  {save.isPending ? tx.common.saving : tx.editPage.saveAndLeave}
                </button>
              )}
              <button type="button" className={BTN_DANGER} onClick={() => ((done.current = true), blocker.proceed())}>
                {tx.editPage.leave}
              </button>
            </>
          }
        >
          {draftKept(slot) ? tx.editPage.leaveKept : tx.editPage.leaveLost}
        </ConfirmDialog>
      )}
    </div>
  );
}

/**
 * The on-screen keyboard lies over the page without resizing it, and the browser then moves the page to show the
 * cursor, which would take the action bar off the screen. While it is open the shell is as tall as what is visible
 * (read.css, `data-kb`).
 */
function useKeyboardFit() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const fit = () => {
      const open = vv.scale === 1 && vv.height < root.clientHeight * 0.8;
      root.toggleAttribute('data-kb', open);
      root.style.setProperty('--kb-visible', `${vv.height}px`);
      if (open) window.scrollTo(0, 0);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
      root.removeAttribute('data-kb');
      root.style.removeProperty('--kb-visible');
    };
  }, []);
}

/**
 * Files dropped on or pasted into the editor: each is uploaded next to the document (`<doc folder>/<name>`, a free
 * name if it is taken) right away, and the editor gets Markdown links to the uploaded ones. A writer whose edits go to
 * review cannot upload: the server takes no files as proposals.
 */
function useFileDrop(space: string, path: string, writeRoute: 'commit' | 'propose' | undefined) {
  const qc = useQueryClient();
  const limit = useMaxFileBytes();
  const [lines, setLines] = useState<{ text: string; bad: boolean }[]>([]);
  const onFiles = async (files: File[]): Promise<string | null> => {
    if (writeRoute === 'propose') {
      setLines([{ text: tx.media.needsDirect, bad: true }]);
      return null;
    }
    const folder = folderOf(path);
    const links: string[] = [];
    const out: { text: string; bad: boolean }[] = [];
    const show = (text: string, bad = false) => {
      out.push({ text, bad });
      setLines([...out]);
    };
    for (const file of files) {
      if (limit !== null && file.size > limit) {
        show(`${file.name}: ${tx.media.tooLarge(formatSize(limit))}`, true);
        continue;
      }
      try {
        const up = await uploadNew(space, folder, file);
        if (!up) show(tx.media.namesTaken(file.name), true);
        else if (up.res.status !== 'committed' || !up.res.doc) show(`${file.name}: ${tx.media.needsDirect}`, true);
        else {
          links.push(fileLink(up.name));
          show(`${up.name}: ${tx.media.uploaded(up.res.doc.rev)}`);
        }
      } catch (err) {
        show(`${file.name}: ${tx.media.failed(errorText(err))}`, true);
      }
    }
    if (links.length > 0) await qc.invalidateQueries({ queryKey: ['list', space] });
    return links.length > 0 ? links.join('\n') : null;
  };
  return { onFiles, lines };
}
