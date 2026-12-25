// Shared editing elements: diff, write errors, the conflict screen, the write result. Styles: pages/read/read.css.
import '../pages/read/read.css';
import { lazy, Suspense, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api/client';
import type { Proposal } from '../api/types';
import { conflictText, diffLines, diffTexts, hasChanges, type Conflict } from '../lib/edit';
import { formatSize, formatTime } from '../lib/format';
import { useDisplayOf } from '../lib/names';
import { routes } from '../lib/routes';
import { AuthorLine, errorText } from './ui';
import { tx } from '../i18n';

/** CodeMirror as a separate chunk: viewing and search don't load it. */
const LazyCodeEditor = lazy(() => import('./CodeEditor'));

export function Editor(props: { value: string; onChange: (v: string) => void; label: string; onSave?: () => void; onFiles?: (files: File[]) => Promise<string | null> }) {
  return (
    <Suspense fallback={<div className="cm-loading">{tx.editor.loading}</div>}>
      <LazyCodeEditor {...props} />
    </Suspense>
  );
}

/** Line-by-line unified diff with highlighting. Text only: document content never becomes HTML. */
export function DiffView({ diff, label }: { diff: string; label: string }) {
  if (!hasChanges(diff)) return <p className="dim">{tx.editor.noDifferences}</p>;
  return (
    <pre aria-label={label} className="udiff">
      {diffLines(diff).map((l, i) => (
        <div key={i} data-kind={l.kind}>
          {l.text || ' '}
        </div>
      ))}
    </pre>
  );
}

/** A write error with details that help fix the input. */
export function WriteError({ error }: { error: unknown }) {
  let text = errorText(error);
  let extra: ReactNode = null;
  if (error instanceof ApiError) {
    const d = error.details ?? {};
    switch (error.code) {
      case 'secret_detected': {
        text = tx.editor.secret;
        const findings = Array.isArray(d.findings) ? (d.findings as { rule: string; line: number; column: number }[]) : [];
        extra = findings.length > 0 && (
          <ul>
            {findings.map((f, i) => (
              <li key={i}>
                {tx.editor.secretAt(f.rule, f.line, f.column)}
              </li>
            ))}
          </ul>
        );
        break;
      }
      case 'too_large':
        text = tx.editor.tooLarge(typeof d.limit === 'number' ? formatSize(d.limit) : null);
        break;
      case 'quota_exceeded':
        text = tx.editor.quota;
        break;
      case 'invalid_input': {
        text = tx.editor.invalidInput;
        const issues = Array.isArray(d.issues) ? (d.issues as { path: string; message: string }[]) : [];
        extra = issues.length > 0 && (
          <ul>
            {issues.map((s, i) => (
              <li key={i}>
                {s.path ? `${s.path}: ` : ''}
                {s.message}
              </li>
            ))}
          </ul>
        );
        break;
      }
      case 'conflict':
        text = conflictText(typeof d.reason === 'string' ? d.reason : 'conflict');
        break;
      case 'unsupported':
        text = d.reason === 'kind_mismatch' ? tx.editor.kindMismatch : text;
        break;
    }
  }
  return (
    <div role="alert" className="werr">
      {text}
      {extra}
    </div>
  );
}

/** The write went into a proposal: that's a success, but the document hasn't changed yet. */
export function ProposedNote({ proposal }: { proposal: Proposal }) {
  return (
    <div role="status" className="note-acc">
      {tx.editor.proposalSaved}{' '}
      <Link to={routes.proposal(proposal.id)}>
        {tx.editor.openProposal} <span className="mono">{proposal.id}</span>
      </Link>
    </div>
  );
}

/** Button looks for links and buttons that are not ui/Button (the classes of ui/ui.css). */
export const BTN = 'btn';
export const BTN_PRIMARY = 'btn primary';
export const BTN_DANGER = 'btn danger';

/**
 * Conflict screen: my version, the current version and the diff between them. There is no auto-merge
 * and no "force": the human either takes the current version or continues their edit on top of the
 * current revision and saves it deliberately.
 */
export function ConflictView({
  conflict,
  mine,
  docPath,
  onTakeCurrent,
  onKeepMine,
  onCancel,
}: {
  conflict: Conflict;
  mine: string;
  docPath?: string | undefined;
  onTakeCurrent?: (() => void) | undefined;
  onKeepMine?: (() => void) | undefined;
  onCancel: () => void;
}) {
  const cur = conflict.current;
  const curText = cur?.content;
  const displayOf = useDisplayOf();
  return (
    <section aria-labelledby="conflict-h" className="conflict">
      <header>
        <h2 id="conflict-h">
          {tx.editor.conflictTitle}
        </h2>
        <p>{conflictText(conflict.reason)}</p>
        {cur && (
          <p className="dim">
            {tx.editor.nowRevision(cur.rev)} <AuthorLine author={{ ...cur.author, name: displayOf(cur.author.name) }} />, {formatTime(cur.updated_at)}
          </p>
        )}
      </header>

      <div className="row">
        {onKeepMine && cur && (
          <button type="button" className={BTN_PRIMARY} onClick={onKeepMine}>
            {tx.editor.keepEditing(cur.rev)}
          </button>
        )}
        {onTakeCurrent && curText !== undefined && (
          <button type="button" className={BTN} onClick={onTakeCurrent}>
            {tx.editor.takeCurrent}
          </button>
        )}
        {docPath && cur?.content_truncated && (
          <Link className={BTN} to={docPath} target="_blank">
            {tx.editor.openCurrent}
          </Link>
        )}
        <button type="button" className={BTN} onClick={onCancel}>
          {tx.common.close}
        </button>
      </div>
      {onKeepMine && cur && (
        <p className="hint">
          {tx.editor.keepEditingHint(cur.rev)}
        </p>
      )}

      {cur && curText !== undefined && (
        <div>
          <h3>{tx.editor.diffCurrentMine}</h3>
          <DiffView diff={diffTexts(tx.editor.currentRev(cur.rev), curText, tx.editor.mine, mine)} label={tx.editor.diffCurrentMineLabel} />
        </div>
      )}
      {cur?.content_truncated && <p>{tx.editor.currentTooLarge}</p>}

      <div className="two">
        <div>
          <h3>{tx.editor.myVersion}</h3>
          <pre aria-label={tx.editor.myVersion}>
            {mine}
          </pre>
        </div>
        {curText !== undefined && (
          <div>
            <h3>{tx.editor.currentVersion}</h3>
            <pre aria-label={tx.editor.currentVersion}>
              {curText}
            </pre>
          </div>
        )}
      </div>

      {conflict.diff && (
        <details>
          <summary>{tx.editor.changedSince}</summary>
          <div className="hist-diff">
            <DiffView diff={conflict.diff} label={tx.editor.changedSinceLabel} />
          </div>
        </details>
      )}

      {conflict.diff_truncated && (
        <p>{tx.editor.tooManyChanges}</p>
      )}
    </section>
  );
}
