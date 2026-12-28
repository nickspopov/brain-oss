// Connect an agent (Manage, spec §2.1, §4 Step / AccessSummary, §7, §9.3.10), in three steps:
// 1 Who is it — display name (handle derived, editable), Manager (a person, or someone outside Brain → External),
// Harness; 2 What may it see — spaces and a role each, only what is ticked, never General or all agents on its own, with
// the form-only summary "You are granting" (no server call, no preview op); 3 Hand it over — the real
// `admin_agent_connect`, which creates everything in one transaction or nothing (a refusal is shown under the field it
// names). Create → one screen shown once: the Brain token and a ready config for that harness (Copy, Download), the
// sentence for the agent; then the live check: "Waiting for X…" → "Connected", what it sees, and the
// negative probe the server makes as the agent. The bundle lives only in this component's state: it is not in
// the query cache, the URL or storage, and leaving the page drops it.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { admin, ApiError } from '../../api/client';
import type { AdminPrincipal, AdminSpace, AgentConnectOut, ConnectHarness, Ladder, Role, Trust } from '../../api/types';
import { CONNECT_HARNESSES } from '../../api/types';
import { AdminFrame, CARD, CopyButton, Field, INPUT, useAdminNames } from '../../components/admin';
import { Select } from '../../components/controls';
import { BTN, BTN_PRIMARY, WriteError } from '../../components/edit';
import { ErrorView, Spinner } from '../../components/ui';
import { Avatar } from '../../ui/Avatar';
import { Button, ButtonLink } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { errorText, InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { Step } from '../../ui/Step';
import { NARROW_QUERY, useMedia } from '../../ui/useMedia';
import { invalidateAdmin } from '../../lib/admin';
import { requestIdFor } from '../../lib/edit';
import { formatTime, ROLE_LABEL } from '../../lib/format';
import { accessLine, ENGINE_ROLE, LADDER_LABEL, ladderOptions, requiresApproval } from '../../lib/roles';
import { useSession } from '../../session';
import { tx } from '../../i18n';
import { managePaths } from './paths';

const t = tx.connect;
const m = tx.manage;
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const OUTSIDE = '__outside';
const TRUSTS: Trust[] = ['admin', 'trusted', 'limited'];
/** Harnesses that also connect over stdio (brain-mcp); connectome only does, script never. */
const TRANSPORTS: Record<ConnectHarness, ('http' | 'stdio')[]> = {
  'claude-code': ['http', 'stdio'],
  codex: ['http', 'stdio'],
  connectome: ['stdio'],
  hermes: ['http', 'stdio'],
  letta: ['http', 'stdio'],
  generic: ['http', 'stdio'],
  script: ['http'],
};

/** Handle from the display name: "Research bot" with manager alice → alice-research-bot. */
export function deriveHandle(display: string, manager: string | null): string {
  const slug = display
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return '';
  const full = manager && !slug.startsWith(`${manager}-`) ? `${manager}-${slug}` : slug;
  return full.slice(0, 63).replace(/-+$/, '');
}

export function ConnectAgentPage() {
  const [result, setResult] = useState<AgentConnectOut | null>(null);
  const name = result ? result.principal.display_name || result.principal.name : '';
  return (
    <AdminFrame title={result ? t.onceTitle(name) : m.title} lede={result ? undefined : m.lede}>
      {result ? <OnceScreen r={result} /> : <ConnectForm onCreated={setResult} />}
    </AdminFrame>
  );
}

type Pick = Record<string, Exclude<Ladder, 'none'> | undefined>;
type Field1 = 'display' | 'handle' | 'outside' | 'manager' | 'harness' | 'transport' | 'trust';

/** The field a refused `admin_agent_connect` names (spec §9.3.10): shown under it; step 1 reopens when it is there. */
export function refusedField(err: unknown): Field1 | 'spaces' | null {
  if (!(err instanceof ApiError)) return null;
  if (err.code === 'conflict') return 'handle';
  const path = String((err.details?.issues as { path?: string }[] | undefined)?.[0]?.path ?? err.details?.field ?? '');
  const head = path.split('.')[0];
  const map: Record<string, Field1 | 'spaces'> = { name: 'handle', display_name: 'display', owner: 'manager', outside: 'outside', harness: 'harness', transport: 'transport', trust: 'trust', spaces: 'spaces' };
  return map[head ?? ''] ?? null;
}

function ConnectForm({ onCreated }: { onCreated: (r: AgentConnectOut) => void }) {
  const me = useSession().data;
  const qc = useQueryClient();
  const narrow = useMedia(NARROW_QUERY);
  const people = useQuery({ queryKey: ['admin', 'principals'], queryFn: () => admin.principalList(true) });
  const spaces = useQuery({ queryKey: ['admin', 'spaces'], queryFn: () => admin.spaceList(false) });
  const [f, setF] = useState({ display: '', handle: '', handleEdited: false, manager: me?.name ?? '', outside: '', harness: 'claude-code' as ConnectHarness, transport: 'http' as 'http' | 'stdio', trust: '' as Trust | '' });
  const [picked, setPicked] = useState<Pick>({});
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [problem, setProblem] = useState<{ field: Field1 | 'spaces' | null; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // The same input keeps its request id: a retry after a lost answer does not create twice (it answers conflict).
  const rid = useMemo(() => requestIdFor(), []);
  const external = f.manager === OUTSIDE;
  const managerName = external || !f.manager ? null : f.manager;
  const handle = f.handleEdited ? f.handle : deriveHandle(f.display, managerName);
  const set = (x: Partial<typeof f>) => setF((v) => ({ ...v, ...x }));
  const transports = TRANSPORTS[f.harness];
  const transport = transports.includes(f.transport) ? f.transport : transports[0]!;
  const humans = (people.data?.principals ?? []).filter((p: AdminPrincipal) => p.kind === 'human' && !p.disabled);
  const names = useAdminNames();
  const active = (spaces.data?.spaces ?? []).filter((s) => !s.archived);
  const errorField = error !== null ? refusedField(error) : null;
  const display = f.display.trim() || handle;
  const managerLabel = external ? f.outside.trim() : managerName === me?.name ? m.connect.you : (humans.find((h) => h.name === managerName)?.display_name ?? managerName);
  const granted = active.flatMap((s) => (picked[s.slug] ? [{ slug: s.slug, name: names.space(s.slug), role: picked[s.slug]!, mail: s.inbox }] : []));

  /** Step 1 is complete: name, handle, manager. */
  const check1 = (): boolean => {
    setProblem(null);
    if (!f.display.trim()) return (setProblem({ field: 'display', text: t.displayNameHint }), false);
    if (!NAME_RE.test(handle)) return (setProblem({ field: 'handle', text: tx.principals.nameHint }), false);
    if (external && !f.outside.trim()) return (setProblem({ field: 'outside', text: tx.principals.outsideRequired }), false);
    return true;
  };

  const create = async () => {
    setProblem(null);
    setError(null);
    if (!check1()) return setStep(1);
    setBusy(true);
    try {
      const input = {
        name: handle,
        display_name: f.display.trim(),
        harness: f.harness,
        transport,
        ...(external ? { outside: f.outside.trim() } : managerName ? { owner: managerName } : {}),
        ...(f.trust ? { trust: f.trust } : {}),
        spaces: Object.entries(picked).flatMap(([space, role]) => (role ? [{ space, role: ENGINE_ROLE[role] as Exclude<Role, 'none'> }] : [])),
      };
      const out = await rid.run(input, (request_id) => admin.agentConnect({ ...input, request_id }));
      await invalidateAdmin(qc);
      onCreated(out);
    } catch (err) {
      setError(err);
      // The real call refused: nothing was created (one transaction). Reopen the step whose field it names.
      const field = refusedField(err);
      if (field === 'spaces') setStep(2);
      else if (field !== null) setStep(1);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: Field1 | 'spaces') => (
    <>
      {problem?.field === field && (
        <p role="alert" className="text-sm text-err">
          {problem.text}
        </p>
      )}
      {errorField === field && <Refused error={error} />}
    </>
  );

  const summary = step >= 2 && <GrantSummary name={display} granted={granted} external={external} />;

  return (
    <div className="connect">
      <form
        className="connect-steps"
        aria-label={t.title}
        onSubmit={(e) => {
          e.preventDefault();
          if (step === 1) {
            if (check1()) setStep(2);
          } else if (step === 2) setStep(3);
          else void create();
        }}
      >
        <Step
          n={1}
          state={step === 1 ? 'now' : 'done'}
          heading={m.connect.step1}
          summary={
            step !== 1 && (
              <span className="who-sum">
                <Avatar id={handle} name={display} size="s" ext={external} />
                <b>{display}</b> <span className="mono">{handle}</span> · {t.harnessLabels[f.harness] ?? f.harness}
                {managerLabel && <> · {external ? m.connect.outsideBy(managerLabel) : m.connect.managedBy(managerLabel)}</>}{' '}
                <button type="button" className="link" onClick={() => setStep(1)}>
                  {m.connect.change}
                </button>
              </span>
            )
          }
        >
          <div className="step-body">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Field id="ca-display" label={t.displayName} hint={t.displayNameHint}>
                  <input id="ca-display" className={INPUT} maxLength={200} value={f.display} onChange={(e) => set({ display: e.target.value })} autoFocus />
                </Field>
                {fieldError('display')}
              </div>
              <div>
                <Field id="ca-handle" label={t.handle} hint={t.handleHint}>
                  <input id="ca-handle" className={`${INPUT} font-mono`} maxLength={63} value={handle} onChange={(e) => set({ handle: e.target.value, handleEdited: true })} />
                </Field>
                {fieldError('handle')}
              </div>
              <div className="space-y-2">
                <Field id="ca-manager" label={tx.principals.managerLabel} hint={tx.principals.managerHint}>
                  <div>
                    <Select id="ca-manager" value={f.manager} onChange={(e) => set({ manager: e.target.value })}>
                      <option value="">—</option>
                      {humans.map((p) => (
                        <option key={p.id} value={p.name}>
                          {p.display_name || p.name}
                        </option>
                      ))}
                      <option value={OUTSIDE}>{tx.principals.outsideOption}</option>
                    </Select>
                  </div>
                </Field>
                {fieldError('manager')}
                {external && (
                  <Field id="ca-outside" label={tx.principals.outsideName} hint={tx.principals.externalOwnerHint}>
                    <input id="ca-outside" className={INPUT} maxLength={100} value={f.outside} onChange={(e) => set({ outside: e.target.value })} />
                  </Field>
                )}
                {fieldError('outside')}
              </div>
              <div>
                <Field id="ca-harness" label={t.harness} hint={t.harnessHint}>
                  <div>
                    <Select id="ca-harness" value={f.harness} onChange={(e) => set({ harness: e.target.value as ConnectHarness })}>
                      {CONNECT_HARNESSES.map((h) => (
                        <option key={h} value={h}>
                          {t.harnessLabels[h] ?? h}
                        </option>
                      ))}
                    </Select>
                  </div>
                </Field>
                {fieldError('harness')}
              </div>
            </div>
            {external && <p className="text-xs text-text-3">{tx.principals.externalHint}</p>}
            <details open={errorField === 'transport' || errorField === 'trust' || undefined}>
              <summary className="cursor-pointer text-sm font-medium">{tx.principalPage.tabs.advanced}</summary>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                {transports.length > 1 && (
                  <div>
                    <Field id="ca-transport" label={t.transport}>
                      <div>
                        <Select id="ca-transport" value={transport} onChange={(e) => set({ transport: e.target.value as 'http' | 'stdio' })}>
                          {transports.map((x) => (
                            <option key={x} value={x}>
                              {x === 'http' ? t.transportHttp : t.transportStdio}
                            </option>
                          ))}
                        </Select>
                      </div>
                    </Field>
                    {fieldError('transport')}
                  </div>
                )}
                <div>
                  <Field id="ca-trust" label={tx.principalPage.trust} hint={tx.principals.trustHint}>
                    <div>
                      <Select id="ca-trust" value={f.trust || (external ? 'limited' : 'trusted')} onChange={(e) => set({ trust: e.target.value as Trust })}>
                        {TRUSTS.map((x) => (
                          <option key={x}>{x}</option>
                        ))}
                      </Select>
                    </div>
                  </Field>
                  {fieldError('trust')}
                </div>
              </div>
            </details>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary">
                {m.connect.continue}
              </Button>
              <ButtonLink to={managePaths.agents()} variant="quiet">
                {tx.common.cancel}
              </ButtonLink>
            </div>
          </div>
        </Step>

        <Step
          n={2}
          state={step === 2 ? 'now' : step > 2 ? 'done' : 'todo'}
          heading={m.connect.step2}
          summary={step === 2 ? m.connect.step2Lede : step > 2 ? m.connect.step2Done(granted.length) : m.connect.step2Lede}
        >
          <div className="step-body">
            {spaces.isPending && <Skeleton rows={3} label={tx.common.loading} />}
            {spaces.isError && <InlineError message={errorText(spaces.error)} onRetry={() => void spaces.refetch()} />}
            {spaces.data && active.length === 0 && <p className="text-sm text-text-3">{t.noSpaces}</p>}
            <ul className="adm-list" aria-label={t.step2}>
              {active.map((s) => (
                <SpaceRow key={s.slug} s={s} name={names.space(s.slug)} role={picked[s.slug]} onChange={(role) => setPicked((p) => ({ ...p, [s.slug]: role }))} />
              ))}
            </ul>
            {fieldError('spaces')}
            {narrow && summary}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary">
                {m.connect.continue}
              </Button>
              <Button variant="quiet" onClick={() => setStep(1)}>
                {tx.shell.back}
              </Button>
            </div>
          </div>
        </Step>

        <Step n={3} state={step === 3 ? 'now' : 'todo'} heading={m.connect.step3} summary={m.connect.step3Lede(t.harnessLabels[f.harness] ?? f.harness)}>
          <div className="step-body">
            {narrow && summary}
            {error !== null && errorField === null && <Refused error={error} />}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" busy={busy} busyLabel={t.creating}>
                {t.create}
              </Button>
              <Button variant="quiet" onClick={() => setStep(2)}>
                {tx.shell.back}
              </Button>
            </div>
          </div>
        </Step>
      </form>
      {!narrow && <aside className="connect-sum">{summary}</aside>}
    </div>
  );
}

/** A refused create: the server's words and \"Nothing was created\" (the call is one transaction). */
function Refused({ error }: { error: unknown }) {
  return (
    <div className="space-y-1">
      <WriteError error={error} />
      <p className="text-sm text-text-2">{m.connect.nothingCreated}</p>
    </div>
  );
}

/**
 * Before creating (spec §4 AccessSummary, §9.3.10): only what the form grants — no server call, no count of other
 * spaces, no \"won't see\" line. An internal agent also gets whatever is shared with all agents.
 */
export function GrantSummary({ name, granted, external }: { name: string; granted: { slug: string; name: string; role: Exclude<Ladder, 'none'>; mail: boolean }[]; external: boolean }) {
  return (
    <Card className="box sumcard" aria-live="polite" aria-label={m.connect.granting}>
      <div className="lab">{m.connect.grantingFor(name)}</div>
      <ul>
        {granted.length === 0 && (
          <li className="no">
            <Icon name="x" size="sm" />
            <span>{external ? m.connect.noneExternal : m.connect.none}</span>
          </li>
        )}
        {granted.map((g) => (
          <li key={g.slug} className="yes">
            <Icon name="check" size="sm" />
            <span>
              <b>{g.name}</b> {m.connect.as} {LADDER_LABEL[g.role]}
              {g.mail && <span className="block text-xs text-text-3">{m.connect.withMail}</span>}
            </span>
          </li>
        ))}
        {!external && granted.length > 0 && (
          <li className="yes">
            <Icon name="check" size="sm" />
            <span>{m.connect.plusAll}</span>
          </li>
        )}
      </ul>
      <p className="foot">{m.connect.atomic}</p>
    </Card>
  );
}

function SpaceRow({ s, name, role, onChange }: { s: AdminSpace; name: string; role: Exclude<Ladder, 'none'> | undefined; onChange: (r: Exclude<Ladder, 'none'> | undefined) => void }) {
  const options = ladderOptions({ messages: s.inbox, approval: requiresApproval(s) });
  const fallback: Exclude<Ladder, 'none'> = s.inbox && options.includes('guest') ? 'guest' : 'viewer';
  const id = `ca-space-${s.slug}`;
  return (
    <li className="flex flex-wrap items-center gap-3 text-sm">
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <input type="checkbox" checked={role !== undefined} onChange={(e) => onChange(e.target.checked ? fallback : undefined)} />
        <span className="font-medium t1" title={s.slug}>
          {name}
        </span>
        {s.inbox && <span className="text-xs text-text-3">{t.messagesOn}</span>}
      </label>
      <Select id={id} aria-label={`${t.role}: ${name}`} value={role ?? ''} disabled={role === undefined} onChange={(e) => onChange(e.target.value as Exclude<Ladder, 'none'>)}>
        {role === undefined && <option value="">—</option>}
        {options.map((o) => (
          <option key={o} value={o}>
            {LADDER_LABEL[o]}
          </option>
        ))}
      </Select>
    </li>
  );
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The one screen shown once, then the live check. */
function OnceScreen({ r }: { r: AgentConnectOut }) {
  const navigate = useNavigate();
  const name = r.principal.display_name || r.principal.name;
  const b = r.bundle;
  return (
    <div className="space-y-5">
      <div role="status" className="adm-once">
        <p className="font-medium">{t.onceWarning}</p>
        <div className="space-y-1">
          <p className="font-medium">{t.token}</p>
          <div className="flex flex-wrap items-center gap-2">
            <code aria-label={t.token} className="adm-code">
              {r.token}
            </code>
            <CopyButton text={r.token} label={t.copyToken} />
          </div>
        </div>
      </div>
      <section aria-labelledby="ca-config" className={`${CARD} space-y-2`}>
        <h2 id="ca-config" className="font-semibold">
          {t.configFor(t.harnessLabels[b.harness] ?? b.harness)}
        </h2>
        <p className="text-sm">{b.where}</p>
        <pre tabIndex={0} aria-label={t.configFor(b.harness)} className="adm-pre">
          {b.config}
        </pre>
        <p className="text-xs text-text-3">{t.containsToken}</p>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={b.config} label={t.copyConfig} />
          <button type="button" className="btn" onClick={() => download(b.filename, b.config)}>
            {t.download} {b.filename}
          </button>
        </div>
        <details>
          <summary className="cursor-pointer text-sm">{t.fullGuide}</summary>
          <pre tabIndex={0} aria-label={t.fullGuide} className="adm-pre mt-2">
            {b.text}
          </pre>
          <div className="flex flex-wrap gap-2">
            <CopyButton text={b.text} label={t.copyGuide} />
            <button type="button" className="btn" onClick={() => download(`brain-${r.principal.name}-guide.md`, b.text)}>
              {t.download} brain-{r.principal.name}-guide.md
            </button>
          </div>
        </details>
      </section>
      <section aria-labelledby="ca-sentence" className={`${CARD} space-y-2`}>
        <h2 id="ca-sentence" className="font-semibold">
          {t.sentence}
        </h2>
        <blockquote className="adm-quote">{b.sentence}</blockquote>
        <CopyButton text={b.sentence} label={t.copySentence} />
      </section>
      <LiveCheck name={r.principal.name} display={name} tokenId={r.info.id} />
      <CanSee name={r.principal.name} display={name} />
      <button type="button" className={BTN_PRIMARY} onClick={() => navigate(managePaths.agent(r.principal.name))}>
        {t.done}
      </button>
    </div>
  );
}

const POLL_MS = 3000;
const POLL_FOR_MS = 15 * 60 * 1000;

/** "Waiting for X…" → "Connected" (authenticated first contact, from the server), then Sees / Does not see. */
export function LiveCheck({ name, display, tokenId }: { name: string; display: string; tokenId: string }) {
  const [started] = useState(() => Date.now());
  const [stopped, setStopped] = useState(false);
  const names = useAdminNames();
  const q = useQuery({
    queryKey: ['admin', 'connection', name, tokenId],
    queryFn: () => admin.agentConnection({ name, token_id: tokenId }),
    refetchInterval: (query) => (stopped || query.state.data?.connected || Date.now() - started > POLL_FOR_MS ? false : POLL_MS),
    retry: false,
  });
  if (q.isPending) return <Spinner />;
  if (q.isError) return <ErrorView error={q.error} />;
  const s = q.data;
  const gone = s.token.revoked || s.token.expired;
  return (
    <section aria-labelledby="ca-live" className={`${CARD} space-y-3`} aria-live="polite">
      <h2 id="ca-live" className="font-semibold">
        {s.connected ? t.connected(display) : t.waiting(display)}
        {s.connected && s.last_contact_at && <span className="ml-2 text-sm font-normal text-text-3">{t.lastContact(formatTime(s.last_contact_at))}</span>}
      </h2>
      {gone && <p className="text-sm text-err">{t.tokenGone}</p>}
      {!s.connected && !gone && (
        <>
          <p className="text-sm text-text-2">{t.waitingHint}</p>
          <div className="flex gap-2">
            {!stopped && Date.now() - started <= POLL_FOR_MS ? (
              <button type="button" className={BTN} onClick={() => setStopped(true)}>
                {t.stopWaiting}
              </button>
            ) : (
              <button
                type="button"
                className={BTN}
                onClick={() => {
                  setStopped(false);
                  void q.refetch();
                }}
              >
                {t.checkAgain}
              </button>
            )}
          </div>
        </>
      )}
      {s.connected && (
        <>
          <div>
            <h3 className="text-sm font-semibold">{t.sees}</h3>
            {s.sees.length === 0 ? (
              <p className="text-sm text-text-3">{t.seesNone}</p>
            ) : (
              <ul className="text-sm" aria-label={t.sees}>
                {s.sees.map((x) => (
                  <li key={x.space}>
                    {x.name && x.name !== x.space ? x.name : names.space(x.space)} — {LADDER_LABEL[x.role]}
                    {x.messages_only && <span className="text-text-3">: {t.messagesOnly}</span>}
                    {x.via.length > 0 && <span className="text-text-3"> ({t.via(x.via.join(', '))})</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {s.not_sees && (
            <div>
              <h3 className="text-sm font-semibold">{t.notSees(s.not_sees.count)}</h3>
              {s.not_sees.count > 0 && <p className="text-xs text-text-3">{t.probeHint}</p>}
              <ul className="text-sm" aria-label={t.notSees(s.not_sees.count)}>
                {s.not_sees.probes.map((p) => (
                  <li key={p.space}>
                    {p.name && p.name !== p.space ? p.name : names.space(p.space)} —{' '}
                    {p.confirmed ? <span className="text-ok">{t.probeOk}</span> : <span className="text-err">{t.probeBad(p.list, p.read)}</span>}
                  </li>
                ))}
              </ul>
              {s.not_sees.count > 0 && (
                <p className={`mt-1 text-sm ${s.not_sees.all_confirmed ? 'text-ok' : 'text-err'}`}>
                  {s.not_sees.all_confirmed ? t.probeAllOk : t.probeProblem}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * After creating (spec §9.3.10): "X can see" — the effective access from `admin_access_explain` (personal grants, groups,
 * whatever is shared with all agents), as the server resolves it now.
 */
function CanSee({ name, display }: { name: string; display: string }) {
  const q = useQuery({ queryKey: ['admin', 'explain', name, '', ''], queryFn: () => admin.accessExplain({ principal: name }) });
  const names = useAdminNames();
  const seen = (q.data?.spaces ?? []).filter((s) => !s.archived && (s.member ? s.member.member : s.visible));
  return (
    <section aria-labelledby="ca-cansee" className={`${CARD} sumcard`}>
      <h2 id="ca-cansee" className="lab">
        {m.connect.canSee(display)}
      </h2>
      {q.isPending && <Skeleton rows={2} label={m.connect.canSeeLoading} />}
      {q.isError && <InlineError message={errorText(q.error)} onRetry={() => void q.refetch()} />}
      {q.data && (
        <ul aria-label={m.connect.canSee(display)}>
          {seen.length === 0 && (
            <li className="no">
              <Icon name="x" size="sm" />
              <span>{m.connect.canSeeNothing}</span>
            </li>
          )}
          {seen.map((s) => (
            <li key={s.space} className="yes">
              <Icon name="check" size="sm" />
              <span>{s.member ? accessLine(names.space(s.space), s.member) : `${names.space(s.space)} — ${ROLE_LABEL[s.role]}`}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
