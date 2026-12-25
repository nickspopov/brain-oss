// Shared administration elements: form fields, a copy button, mutations with a
// per-intent `request_id` and cache reset, role selection.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { admin } from '../api/client';
import type { AdminPrincipalRow } from '../api/people';
import type { Role, Subject } from '../api/types';
import { GRANT_ROLE_LABEL, invalidateAdmin, ROLES } from '../lib/admin';
import { newRequestId, requestIdFor } from '../lib/edit';
import { displayOf, spaceNameOf, type DisplayOf } from '../lib/names';
import { Select } from './controls';
import { tx } from '../i18n';
import { PageHead } from '../ui/PageHead';
import '../pages/manage/manage.css';

/** A text input or textarea on the tokens (pages/manage/manage.css). */
export const INPUT = 'adm-inp';
/** A raised card (ui.css `.box`). */
export const CARD = 'box';

export function Field({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id: string }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-text-3">{hint}</p>}
    </div>
  );
}

/** Names on administration screens, from the lists they load anyway (archived spaces and disabled agents included). */
export function useAdminNames(): { person: DisplayOf; space: (slug: string) => string; subject: (s: Subject) => string } {
  const principals = useQuery({ queryKey: ['admin', 'principals'], queryFn: () => admin.principalList(true) }).data?.principals as AdminPrincipalRow[] | undefined;
  const spaces = useQuery({ queryKey: ['admin', 'spaces'], queryFn: () => admin.spaceList(true) }).data?.spaces;
  return useMemo(() => {
    const person = displayOf(principals);
    const homes = new Map((principals ?? []).flatMap((p) => (p.home_space ? [[p.home_space, p.display_name || p.name]] : [])));
    const names = new Map((spaces ?? []).map((s) => [s.slug, spaceNameOf(s, homes.get(s.slug))]));
    return { person, space: (slug) => names.get(slug) ?? slug, subject: (s) => (s.type === 'group' ? tx.grants.group(s.name) : person(s.name)) };
  }, [principals, spaces]);
}

/**
 * An admin-operation mutation: one `request_id` per intent (retrying the same input after a network failure
 * won't perform the action twice; after a success the next click gets a new id); after a success it
 * resets the admin cache and the space list.
 * `freshId`: a new id on every click, for issuing a token (a retry would return "already issued",
 * while the human clicks "Issue" again when they want another token).
 */
export function useAdminMutation<I extends { request_id?: string }, O>(
  fn: (input: I) => Promise<O>,
  onSuccess?: (out: O, input: Omit<I, 'request_id'>) => void,
  opts: { freshId?: boolean } = {},
) {
  const qc = useQueryClient();
  const rid = useMemo(() => requestIdFor(), []);
  return useMutation({
    mutationFn: (input: Omit<I, 'request_id'>) =>
      opts.freshId ? fn({ ...input, request_id: newRequestId() } as I) : rid.run(input, (request_id) => fn({ ...input, request_id } as I)),
    onSuccess: async (out, input) => {
      await invalidateAdmin(qc);
      onSuccess?.(out, input);
    },
  });
}

export function CopyButton({ text, label = tx.adminUi.copy }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
    } catch {
      setDone(false);
    }
  };
  return (
    <button type="button" onClick={() => void copy()} className="btn">
      {done ? tx.adminUi.copied : label}
    </button>
  );
}

export function RoleSelect({ value, onChange, label, id, allowEmpty }: { value: Role | ''; onChange: (r: Role | '') => void; label: string; id?: string; allowEmpty?: string }) {
  return (
    <Select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value as Role | '')}>
      {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
      {ROLES.map((r) => (
        <option key={r} value={r}>
          {GRANT_ROLE_LABEL[r]}
        </option>
      ))}
    </Select>
  );
}

/**
 * Frame of a Manage task (pages/manage): eyebrow "Manage", the one display title, a lede, actions at the right, then
 * tabs and the task. The task list beside it and the access check are the route's (App, ManageLayout).
 */
export function AdminFrame({ title, lede, tabs, actions, children }: { title: ReactNode; lede?: ReactNode; tabs?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="adm-page">
      <div className="adm-head">
        <PageHead eyebrow={tx.shell.manage} title={title} lede={lede} />
        {actions && <div className="adm-actions">{actions}</div>}
      </div>
      {tabs}
      <div className="adm-body">{children}</div>
    </div>
  );
}

/** Known harnesses (owner pain 1a.2: a select, not a free-text box). Value is what the server stores. */
export const HARNESS_OPTIONS: { value: string; label: string; aliases?: string[] }[] = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'connectome', label: 'Connectome' },
  { value: 'hermes', label: 'Hermes' },
  { value: 'letta', label: 'Letta' },
  { value: 'openclaw', label: 'OpenClaw' },
  { value: 'script', label: 'Script/cron', aliases: ['cron'] },
];
const OTHER = '__other';

/** Option of a stored harness value: a known one (or its alias), else "Other". */
export function harnessChoice(value: string): string {
  if (value === '') return '';
  const v = value.toLowerCase();
  return HARNESS_OPTIONS.find((o) => o.value === v || o.aliases?.includes(v))?.value ?? OTHER;
}

/** Harness: a select of known values; "Other…" opens a text field. `value` is the stored text. */
export function HarnessField({ id, value, onChange, hint }: { id: string; value: string; onChange: (v: string) => void; hint?: string }) {
  const [other, setOther] = useState(() => harnessChoice(value) === OTHER);
  const choice = other ? OTHER : harnessChoice(value);
  return (
    <Field id={id} label={tx.principals.harness} {...(hint ? { hint } : {})}>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          id={id}
          value={choice}
          onChange={(e) => {
            const v = e.target.value;
            setOther(v === OTHER);
            // Keep the stored alias (cron) when its option is re-chosen; "Other" starts empty.
            onChange(v === OTHER ? '' : v === harnessChoice(value) && v !== '' ? value : v);
          }}
        >
          <option value="">{tx.principals.harnessNone}</option>
          {HARNESS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          <option value={OTHER}>{tx.principals.harnessOther}</option>
        </Select>
        {other && (
          <input
            aria-label={tx.principals.harnessOtherName}
            className={`${INPUT} w-56`}
            maxLength={64}
            value={value}
            autoFocus
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
    </Field>
  );
}

export function Done({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="adm-done">
      {children}
    </p>
  );
}
