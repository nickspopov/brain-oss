// read.write_route (contract 1.24): what a write of the document by the caller would do now, for people only. The UI
// makes task-list checkboxes clickable only on `commit`. The route must agree with what `write` really does for every
// grant shape (space, narrower path, broader path, doc-level), review setting and trust; agents never get the field.
// A task toggle is a plain `write` with expected_rev: a stale rev is a conflict that writes nothing, a Viewer is refused.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import type { PrincipalRow, Role, SpaceRow } from '../../src/store/types.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { sessionLogin, type SessionClient } from '../helpers/uiworld.js';

let h: Harness;
let w: World;
let open: SpaceRow;
let review: SpaceRow;
let limitedReview: SpaceRow;
const people: Record<string, PrincipalRow> = {};
const sessions: Record<string, SessionClient> = {};

const password = (name: string) => `write-route-${name}-password-123`;

function grant(space: SpaceRow, who: string, role: Role, target: { path?: string; docId?: string } = {}) {
  setGrant(
    h.core,
    {
      spaceId: space.id,
      scope: target.docId ? 'doc' : target.path ? 'path' : 'space',
      pathPrefix: target.path ?? null,
      docId: target.docId ?? null,
      role,
      subjectType: 'principal',
      subjectId: people[who]!.id,
    },
    w.principals.alice.id,
  );
}

let n = 0;
/** A fresh document written by alice (superadmin). */
async function doc(space: SpaceRow, path: string): Promise<{ id: string; path: string }> {
  const p = path.replace('{n}', String(++n));
  const r = await sessions.alice!.call<{ doc: { id: string; path: string } }>('write', { space: space.slug, path: p, content: '# t\n\n- [ ] one\n', message: 'seed' });
  return r.doc;
}

beforeAll(async () => {
  h = await startHarness();
  w = buildWorld(h);
  const alice = w.principals.alice;
  open = createSpace(h.core, { slug: 'wr-open', name: 'Open', protectedPaths: ['locked-ed.md', 'locked-adm.md'] }, alice.id);
  review = createSpace(h.core, { slug: 'wr-review', name: 'Review', reviewMode: 'all' }, alice.id);
  limitedReview = createSpace(h.core, { slug: 'wr-limited', name: 'Limited', reviewMode: 'limited' }, alice.id);
  for (const [name, trust] of [
    ['ed', 'trusted'],
    ['viewer', 'trusted'],
    ['prop', 'trusted'],
    ['adm', 'trusted'],
    ['low', 'limited'],
  ] as const) {
    people[name] = createPrincipal(h.core, { name, kind: 'human', trust, password: password(name) }, alice.id);
  }
  grant(open, 'ed', 'write');
  grant(open, 'ed', 'read', { path: 'ro/' });
  grant(open, 'viewer', 'read');
  grant(open, 'viewer', 'write', { path: 'drafts/' });
  grant(open, 'prop', 'propose');
  grant(open, 'adm', 'admin');
  grant(review, 'ed', 'write');
  grant(review, 'adm', 'admin');
  grant(limitedReview, 'ed', 'write');
  grant(limitedReview, 'low', 'write');
  sessions.alice = await sessionLogin(h, 'alice', 'correct-horse-battery-staple');
  for (const name of Object.keys(people)) sessions[name] = await sessionLogin(h, name, password(name));
}, 120_000);
afterAll(async () => {
  await h?.close();
});

interface ReadOut {
  doc: { rev: number; path: string };
  content: string;
  write_route?: 'commit' | 'propose';
}

describe('read.write_route agrees with what write does', () => {
  const cases: { name: string; who: string; space: () => SpaceRow; path: string; route: 'commit' | 'propose' | undefined }[] = [
    { name: 'Editor on the space', who: 'ed', space: () => open, path: 'a{n}.md', route: 'commit' },
    { name: 'Editor, narrower read-only path grant', who: 'ed', space: () => open, path: 'ro/a{n}.md', route: undefined },
    { name: 'Viewer on the space', who: 'viewer', space: () => open, path: 'a{n}.md', route: undefined },
    { name: 'Viewer, broader write path grant', who: 'viewer', space: () => open, path: 'drafts/a{n}.md', route: 'commit' },
    { name: 'Proposer', who: 'prop', space: () => open, path: 'a{n}.md', route: 'propose' },
    { name: 'Editor on a protected path', who: 'ed', space: () => open, path: 'locked-ed.md', route: 'propose' },
    { name: 'Admin on a protected path', who: 'adm', space: () => open, path: 'locked-adm.md', route: 'commit' },
    { name: 'Editor, review_mode all', who: 'ed', space: () => review, path: 'a{n}.md', route: 'propose' },
    { name: 'Admin, review_mode all', who: 'adm', space: () => review, path: 'a{n}.md', route: 'commit' },
    { name: 'limited trust, review_mode limited', who: 'low', space: () => limitedReview, path: 'a{n}.md', route: 'propose' },
    { name: 'trusted, review_mode limited', who: 'ed', space: () => limitedReview, path: 'a{n}.md', route: 'commit' },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const d = await doc(c.space(), c.path);
      const s = sessions[c.who]!;
      const read = await s.call<ReadOut>('read', { id: d.id });
      expect(read.write_route).toBe(c.route);
      const res = await s.raw<{ status: string }>('write', { space: c.space().slug, path: d.path, content: read.content.replace('[ ]', '[x]'), expected_rev: read.doc.rev, message: 'Toggle task: one' });
      if (c.route === undefined) {
        expect(res.status).toBe(403);
        expect(res.body.ok).toBe(false);
      } else {
        expect(res.status).toBe(200);
        expect(res.body.ok && res.body.result.status).toBe(c.route === 'commit' ? 'committed' : 'proposed');
      }
    });
  }

  it('a doc-level grant decides: propose on one document of a space where the caller is Editor', async () => {
    const d = await doc(open, 'doclevel{n}.md');
    grant(open, 'ed', 'propose', { docId: d.id });
    expect((await sessions.ed!.call<ReadOut>('read', { id: d.id })).write_route).toBe('propose');
  });

  it('absent for agents (any transport), for a deleted document and for a binary file', async () => {
    const d = await doc(w.spaces['proj-alpha'], 'agent{n}.md');
    const agent = await w.client('alphabot').call<ReadOut>('read', { id: d.id });
    expect('write_route' in agent).toBe(false);
    const mcp = await w.client('alphabot', 'mcp').call<ReadOut>('read', { id: d.id });
    expect('write_route' in mcp).toBe(false);
    expect((await sessions.alice!.call<ReadOut>('read', { id: d.id })).write_route).toBe('commit');
    await sessions.alice!.call('delete', { id: d.id, expected_rev: 1, message: 'gone' });
    expect('write_route' in (await sessions.alice!.call<ReadOut>('read', { id: d.id }))).toBe(false);
    const file = await sessions.alice!.call<{ doc: { id: string } }>('write', { space: open.slug, path: 'f.bin', content_base64: Buffer.from([0, 1, 2]).toString('base64'), message: 'bin' });
    expect('write_route' in (await sessions.alice!.call<ReadOut>('read', { id: file.doc.id, format: 'meta' }))).toBe(false);
  });

  it('format meta carries it too (the Read page reads meta first)', async () => {
    const d = await doc(open, 'meta{n}.md');
    expect((await sessions.ed!.call<ReadOut>('read', { id: d.id, format: 'meta' })).write_route).toBe('commit');
  });
});

describe('a task toggle is a plain write with expected_rev', () => {
  it('a stale rev is a conflict and writes nothing', async () => {
    const d = await doc(open, 'stale{n}.md');
    const first = await sessions.ed!.call<ReadOut>('read', { id: d.id });
    await sessions.alice!.call('write', { space: open.slug, path: d.path, content: '# t\n\n- [ ] one\n- [ ] two\n', expected_rev: 1, message: 'agent edit' });
    const res = await sessions.ed!.raw('write', { space: open.slug, path: d.path, content: first.content.replace('[ ]', '[x]'), expected_rev: first.doc.rev, message: 'Toggle task: one' });
    expect(res.status).toBe(409);
    expect(res.body.ok === false && res.body.error.code).toBe('conflict');
    const now = await sessions.ed!.call<ReadOut>('read', { id: d.id });
    expect(now.doc.rev).toBe(2);
    expect(now.content).toBe('# t\n\n- [ ] one\n- [ ] two\n');
  });

  it('a Viewer is refused and nothing is written', async () => {
    const d = await doc(open, 'viewer{n}.md');
    const read = await sessions.viewer!.call<ReadOut>('read', { id: d.id });
    const res = await sessions.viewer!.raw('write', { space: open.slug, path: d.path, content: read.content.replace('[ ]', '[x]'), expected_rev: read.doc.rev, message: 'Toggle task: one' });
    expect(res.status).toBe(403);
    expect(res.body.ok === false && res.body.error.code).toBe('forbidden');
    expect((await sessions.alice!.call<ReadOut>('read', { id: d.id })).doc.rev).toBe(1);
  });
});
