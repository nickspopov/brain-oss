// Document actions (spec §2.1 Read, §8): Edit · History · ⋯ (Move, Delete) in the top bar — on a phone History is the
// clock and Edit sits in ⋯; a file offers New version instead of Edit. The panels (move, delete, upload) open under
// the document's meta line; an old revision offers its one-click revert in its banner.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { api } from '../api/client';
import type { DocInfo } from '../api/types';
import { invalidateSpace, pathProblem, requestIdFor } from '../lib/edit';
import { routes } from '../lib/routes';
import { Button, ButtonLink } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { IconLink } from '../ui/IconButton';
import { Menu, MENU_ITEM } from '../ui/Menu';
import { ProposedNote, WriteError } from './edit';
import { UploadForm } from './UploadForm';
import { tx } from '../i18n';

export type DocPanel = 'move' | 'delete' | 'upload' | null;

/** A message passed along with navigation (`navigate(..., { state: { notice } })`). */
export function Notice() {
  const notice = (useLocation().state as { notice?: unknown } | null)?.notice;
  if (typeof notice !== 'string') return null;
  return (
    <p role="status" className="note-ok">
      {notice}
    </p>
  );
}

/** The document's actions for the top bar (a toolbar named “Actions”). */
export function DocToolbar({
  space,
  doc,
  old,
  phone,
  panel,
  setPanel,
}: {
  space: string;
  doc: DocInfo;
  /** An old revision is open: only History. */
  old: boolean;
  phone: boolean;
  panel: DocPanel;
  setPanel: (p: DocPanel) => void;
}) {
  const toggle = (p: DocPanel) => setPanel(panel === p ? null : p);
  const live = !doc.deleted && !old;
  const text = doc.kind === 'text';
  return (
    <div className="actions" role="toolbar" aria-label={tx.docActions.toolbar}>
      {live && text && !phone && (
        <ButtonLink to={routes.edit(space, doc.path)} icon="pencil">
          {tx.docActions.edit}
        </ButtonLink>
      )}
      {live && !text && (
        <Button aria-expanded={panel === 'upload'} onClick={() => toggle('upload')}>
          {tx.docActions.newVersion}
        </Button>
      )}
      {phone ? (
        <IconLink to={routes.history(space, doc.path)} icon="clock" label={tx.common.history} />
      ) : (
        <ButtonLink to={routes.history(space, doc.path)} icon="clock">
          {tx.common.history}
        </ButtonLink>
      )}
      {live && (
        <Menu label={tx.library.read.more} button={<Icon name="more" />} buttonClass="ib">
          {(close) => (
            <>
              {text && phone && (
                <Link role="menuitem" className={MENU_ITEM} to={routes.edit(space, doc.path)}>
                  {tx.docActions.edit}
                </Link>
              )}
              <button
                role="menuitem"
                type="button"
                className={MENU_ITEM}
                onClick={() => {
                  toggle('move');
                  close();
                }}
              >
                {tx.docActions.move}
              </button>
              <button
                role="menuitem"
                type="button"
                className={MENU_ITEM}
                onClick={() => {
                  toggle('delete');
                  close();
                }}
              >
                {tx.docActions.delete}
              </button>
            </>
          )}
        </Menu>
      )}
    </div>
  );
}

/** The open panel under the meta line. */
export function DocPanels({ space, doc, panel, setPanel }: { space: string; doc: DocInfo; panel: DocPanel; setPanel: (p: DocPanel) => void }) {
  if (doc.deleted || panel === null) return null;
  return (
    <div className="panelbox">
      {panel === 'move' && <MovePanel space={space} doc={doc} onClose={() => setPanel(null)} />}
      {panel === 'delete' && <DeletePanel space={space} doc={doc} onClose={() => setPanel(null)} />}
      {panel === 'upload' && (
        <div className="dpanel">
          <UploadForm space={space} replace={{ path: doc.path, rev: doc.rev }} />
        </div>
      )}
    </div>
  );
}

/** One-click revert: a new revision with the body of the open one (`revert`). */
export function RevertButton({ space, doc, toRev }: { space: string; doc: DocInfo; toRev: number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const idFor = useMemo(() => requestIdFor(), []);
  const revert = useMutation({
    mutationFn: () => {
      const input = { space, path: doc.path, to_rev: toRev, expected_rev: doc.rev, message: tx.docActions.revertMessage(toRev) };
      return idFor.run(input, (request_id) => api.revert({ ...input, request_id }));
    },
    onSuccess: async (res) => {
      await invalidateSpace(qc, space);
      if (res.status === 'committed') {
        navigate(routes.doc(space, doc.path), { state: { notice: res.unchanged ? tx.docActions.revertUnchanged : tx.docActions.revertDone(res.doc?.rev ?? '') } });
      }
    },
    onError: () => invalidateSpace(qc, space),
  });
  return (
    <>
      <Button variant="primary" busy={revert.isPending} onClick={() => revert.mutate()}>
        {tx.docActions.revertButton}
      </Button>
      {revert.isError && <WriteError error={revert.error} />}
      {revert.data?.status === 'proposed' && revert.data.proposal && <ProposedNote proposal={revert.data.proposal} />}
    </>
  );
}

function MovePanel({ space, doc, onClose }: { space: string; doc: DocInfo; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [to, setTo] = useState(doc.path);
  const [problem, setProblem] = useState<string | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);
  const move = useMutation({
    mutationFn: (toPath: string) => {
      const input = { space, path: doc.path, to_path: toPath, expected_rev: doc.rev, message: tx.docActions.moveMessage(toPath) };
      return idFor.run(input, (request_id) => api.move({ ...input, request_id }));
    },
    onSuccess: async (res) => {
      await invalidateSpace(qc, space);
      navigate(routes.doc(space, res.doc.path), { replace: true, state: { notice: tx.docActions.moved(doc.path, res.doc.path) } });
    },
  });
  return (
    <form
      aria-label={tx.docActions.move}
      className="dpanel"
      onSubmit={(e) => {
        e.preventDefault();
        const p = pathProblem(to) ?? (to === doc.path ? tx.docActions.pathUnchanged : null);
        setProblem(p);
        if (!p) move.mutate(to);
      }}
    >
      <label>
        <span>{tx.docActions.newPathIn(space)}</span>
        <input aria-label={tx.docActions.newPath} value={to} onChange={(e) => setTo(e.target.value)} className="inp mono" />
      </label>
      {problem && <p className="warn-line">{problem}</p>}
      {move.isError && <WriteError error={move.error} />}
      <div className="row">
        <Button type="submit" variant="primary" busy={move.isPending}>
          {tx.docActions.move}
        </Button>
        <Button variant="quiet" onClick={onClose}>
          {tx.common.cancel}
        </Button>
      </div>
    </form>
  );
}

function DeletePanel({ space, doc, onClose }: { space: string; doc: DocInfo; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const idFor = useMemo(() => requestIdFor(), []);
  const del = useMutation({
    mutationFn: () => {
      const input = { space, path: doc.path, expected_rev: doc.rev, message: tx.docActions.deleteMessage(doc.path) };
      return idFor.run(input, (request_id) => api.delete({ ...input, request_id }));
    },
    onSuccess: async () => {
      await invalidateSpace(qc, space);
      navigate(routes.space(space), { replace: true, state: { notice: tx.docActions.deleted(doc.title || doc.path) } });
    },
  });
  return (
    <div role="group" aria-label={tx.docActions.deleteGroup} className="dpanel danger">
      <p>{tx.docActions.deleteConfirm(doc.title || doc.path)}</p>
      {del.isError && <WriteError error={del.error} />}
      <div className="row">
        <Button variant="danger" busy={del.isPending} onClick={() => del.mutate()}>
          {tx.docActions.deleteToTrash}
        </Button>
        <Button variant="quiet" onClick={onClose}>
          {tx.common.cancel}
        </Button>
      </div>
    </div>
  );
}
