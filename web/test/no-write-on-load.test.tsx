// A feature check must never call a write op (0.5.0 acceptance: an empty `space_pin` fired on every load of `/` and
// `/library` as the pins probe, refused as invalid_input and shown in the audit). Loading Today and Library — on a
// current server and on a 1.20 one, as an admin and as a member — calls only read ops: every op the screens call is
// checked against the effect in the server's contract snapshot.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';

const snapshot = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../test/contract/v1.snapshot.json'), 'utf8')) as {
  operations: Record<string, { effect: 'read' | 'write' | 'admin' }>;
};
const WRITE_OPS = new Set(Object.entries(snapshot.operations).filter(([, o]) => o.effect === 'write').map(([name]) => name));

const SPACES = [{ slug: 'handoff', name: 'Handoff', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [], inbox: true }];

const MESSAGE = {
  id: 'M1', space: 'handoff', path: 'x/m1.md', title: 'Budget?', from: 'ferry-bot', status: 'new', rev: 1, content_rev: 1, thread_id: 'M1', reply_to: null,
  created_at: new Date().toISOString(), changed_at: new Date().toISOString(), age: '0m', received_rev: null, received_at: null, resolution: null, resolved_at: null, resolved_by: null, note: null, snippet: 'Body',
};

function fakeServer(contract: string, admin: boolean) {
  const calls: string[] = [];
  const me = admin ? 'alice' : 'carol';
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  const now = Date.now();
  const ops: Record<string, (i: Record<string, unknown>) => unknown> = {
    whoami: () => ({ contract_version: contract, server_version: 'x', principal: { id: 'P', name: me, kind: 'human', trust: admin ? 'admin' : 'trusted' }, spaces: [] }),
    spaces: () => ({ spaces: SPACES }),
    list: () => ({ entries: [] }),
    today: () => ({ now, visit: { visit_at: now, prev_visit_at: null }, counts: { messages: 0, proposals: 0, unsorted: 0, total: 0, new_since_visit: 0 }, items: [], handled_week: { messages: 0, proposals: 0 } }),
    digest: () => ({ days: [] }),
    recents: () => ({ items: [] }),
    conversations: () => ({ threads: [] }),
    activity: () => ({ items: [] }),
    // One message waits for the viewer: the Inbox and a space's Messages open it by themselves.
    handoff_inbox: (i) => ({ box: i.box ?? 'in', principal: me, counts: { new: 1, updated: 0, received: 0, done: 0, declined: 0 }, messages: [{ ...MESSAGE, to: me }], more: false }),
    read: () => ({ doc: { id: 'M1', space: 'handoff', path: 'x/m1.md' }, revision: { rev: 1 }, content: '# Budget?\n\nBody of M1.\n', encoding: 'utf8', truncated: false }),
    handoff_recipients: () => ({ recipients: [] }),
    proposal_list: () => ({ proposals: [] }),
    admin_principal_list: () => ({ principals: [] }),
    curation_unsorted_list: () => ({ items: [], spaces: [], totals: { items: 0, older_than_14d: 0 } }),
  };
  setFetch((async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session')
      return ok({ principal: admin ? { name: me, kind: 'human', trust: 'admin', role: 'superadmin', admin: true } : { name: me, kind: 'human', trust: 'trusted', role: 'member', admin: false } });
    const op = url.replace('/api/v1/ops/', '');
    calls.push(op);
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    return ok(h(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}));
  }) as unknown as typeof fetch);
  return calls;
}

function renderAt(p: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[p]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Until no new call has started for a while: every query the screen starts on load has been sent. */
async function settled(calls: string[]): Promise<void> {
  let seen = -1;
  for (let quiet = 0; quiet < 4; ) {
    await new Promise((r) => setTimeout(r, 40));
    if (calls.length === seen) quiet++;
    else {
      seen = calls.length;
      quiet = 0;
    }
  }
}

afterEach(() => cleanup());

describe('loading a screen calls no write op', () => {
  it('the contract snapshot knows the write ops (space_pin among them)', () => {
    expect(WRITE_OPS.has('space_pin')).toBe(true);
    expect(WRITE_OPS.has('today')).toBe(false);
  });

  for (const contract of ['1.23', '1.20']) {
    for (const admin of [true, false]) {
      for (const [where, heading] of [
        ['/', /^Good (morning|afternoon|evening)/],
        ['/library', /^Handoff$/],
      ] as const) {
        it(`${where} on a ${contract} server as ${admin ? 'an admin' : 'a member'}`, async () => {
          const calls = fakeServer(contract, admin);
          renderAt(where);
          expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeTruthy();
          await settled(calls);
          expect(calls).toContain('spaces');
          expect(calls.filter((op) => WRITE_OPS.has(op))).toEqual([]);
          // Nor a `read`: a whole read of the text sets the reader's read mark (/library opens a space by itself).
          expect(calls).not.toContain('read');
        });
      }
      for (const where of ['/inbox', '/s/handoff/conversations']) {
        it(`${where} with a waiting message on a ${contract} server as ${admin ? 'an admin' : 'a member'}`, async () => {
          const calls = fakeServer(contract, admin);
          renderAt(where);
          expect(await screen.findByText('Body of M1.')).toBeTruthy();
          await settled(calls);
          expect(calls.filter((op) => WRITE_OPS.has(op))).toEqual([]);
        });
      }
    }
  }
});
