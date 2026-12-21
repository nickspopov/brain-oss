// Secret channels (contract 1.25, design proj-brain/design/secrets-and-cli.md §3, §8): server side.
// The server never sees values: here `enc`/`ct` are opaque random bytes with a canary inside, and the canary must end
// up nowhere (DB, WAL, logs, audit). Names are metadata: the name canary is in the audit and nowhere else on disk.
// alphabot (receiver) and betabot (sender) can mail each other through `handoff`; alice-helper is a bystander.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { removeGrant, setGrant } from '../../src/core/grants.js';
import { revokeToken, issueToken } from '../../src/core/tokens.js';
import { setDisabled } from '../../src/core/principals.js';
import { getPrincipalById } from '../../src/store/principals.js';
import { defineOp } from '../../src/ops/define.js';
import { z } from 'zod';
import { makeClient, type Client, type RawResponse } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { cloneHarness, envelopeOf } from '../helpers/twin.js';

let h: Harness;
let w: World;
const extra: Harness[] = [];

afterEach(async () => {
  for (const x of extra.splice(0)) await x.close();
  await h?.close();
});

const key = (): string => randomBytes(32).toString('base64url');
const tag = randomBytes(4).toString('hex');
/** A name canary: valid name, unique per run. */
const NAME = `ZQNAME_${tag.toUpperCase()}`;
/** A value canary inside the ciphertext bytes (the server only sees base64url of these). */
const VALUE = `zqvalue${tag}`;
const sealed = (marker = VALUE): { enc: string; ct: string } => ({
  enc: key(),
  ct: Buffer.concat([randomBytes(16), Buffer.from(marker), randomBytes(16)]).toString('base64url'),
});

async function setup(): Promise<{ r: Client; s: Client; other: Client }> {
  h = await startHarness();
  w = buildWorld(h, 'rest');
  return { r: w.client('alphabot'), s: w.client('betabot'), other: w.client('alice-helper') };
}

interface Opened {
  channel_id: string;
  expires_at: string;
  url: string;
}
const open = (c: Client, input: Record<string, unknown> = {}): Promise<Opened> =>
  c.call<Opened>('secret_open', { pubkey: key(), names: [NAME, 'STRIPE_WEBHOOK_SECRET'], sender: 'betabot', ...input });
const send = (c: Client, id: string, input: Record<string, unknown> = {}) =>
  c.raw('secret_send', { channel_id: id, receiver: 'alphabot', names: ['STRIPE_WEBHOOK_SECRET', NAME], ...sealed(), ...input });

function rowCounts(): Record<string, number> {
  const tables = (h.core.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, (h.core.db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n]));
}

function diskText(): string {
  h.core.db.pragma('wal_checkpoint(PASSIVE)');
  const files = fs.readdirSync(h.dataDir).filter((f) => f.startsWith('brain.db'));
  return files.map((f) => fs.readFileSync(path.join(h.dataDir, f)).toString('latin1')).join('\n');
}

/** Transition rows of the core (outcome ok); refusals are audited by execute with field names only. */
function auditOf(op: string): { detail: string; request_id: string | null; principal_id: string | null; token_id: string | null }[] {
  return h.core.db.prepare("SELECT detail, request_id, principal_id, token_id FROM audit WHERE op = ? AND outcome = 'ok' ORDER BY id").all(op) as never;
}

const code = (r: RawResponse): string | undefined => (r.body.ok ? undefined : r.body.error.code);

describe('secret channel: the full flow', () => {
  it('open → get → send → wait → ack; only audit rows change; the value canary is nowhere, the name canary only in the audit', async () => {
    const { r, s } = await setup();
    const before = rowCounts();
    const o = await open(r);
    expect(o.channel_id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(o.url).toBe(`${h.config.origin}/secrets/${o.channel_id}`);

    type View = { state: string; role: string; receiver: { name: string; external: boolean }; sender: { name: string }; names: string[]; pubkey: string };
    const asSender = await s.call<View>('secret_get', { channel_id: o.channel_id });
    expect(asSender).toMatchObject({ state: 'open', role: 'sender', receiver: { name: 'alphabot', external: false }, sender: { name: 'betabot' } });
    expect(asSender.names).toEqual([NAME, 'STRIPE_WEBHOOK_SECRET']);
    const asReceiver = await r.call<View>('secret_get', { channel_id: o.channel_id });
    expect(asReceiver).toMatchObject({ state: 'open', role: 'receiver' });

    const pending = await s.call<{ channels: View[] }>('secret_list', {});
    expect(pending.channels.map((c) => c.role)).toEqual(['sender']);

    const box = sealed();
    const sent = await s.raw('secret_send', { channel_id: o.channel_id, receiver: 'alphabot', names: ['STRIPE_WEBHOOK_SECRET', NAME], ...box });
    expect(sent.body).toEqual({ ok: true, result: { state: 'accepted' } });
    expect(sent.headers['cache-control']).toBe('no-store');

    const got = await r.raw<{ state: string; enc: string; ct: string; sender: string; names: string[] }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 });
    expect(got.body.ok && got.body.result).toMatchObject({ state: 'delivered', sender: 'betabot', enc: box.enc, ct: box.ct });
    expect(got.headers['cache-control']).toBe('no-store');
    const acked = await r.call('secret_ack', { channel_id: o.channel_id, outcome: 'installed', sink: 'env' });
    expect(acked).toEqual({ state: 'closed', outcome: 'installed' });
    expect(code(await s.raw('secret_get', { channel_id: o.channel_id }))).toBe('not_found');
    expect(h.core.secrets.channels.size).toBe(0);

    const after = rowCounts();
    for (const [t, n] of Object.entries(after)) if (t !== 'audit') expect([t, n]).toEqual([t, before[t]]);
    expect(after.audit).toBeGreaterThan(before.audit!);
    // One row per transition, with names only where the design says (open) and the receiver's claim on ack.
    expect(auditOf('secret_open').map((a) => JSON.parse(a.detail))).toEqual([
      expect.objectContaining({ channel: o.channel_id, receiver: 'alphabot', sender: 'betabot', names: [NAME, 'STRIPE_WEBHOOK_SECRET'].sort(), ttl_seconds: 600 }),
    ]);
    expect(auditOf('secret_send').map((a) => JSON.parse(a.detail))).toEqual([expect.objectContaining({ channel: o.channel_id, sender: 'betabot' })]);
    expect(auditOf('secret_wait').map((a) => JSON.parse(a.detail))).toEqual([expect.objectContaining({ channel: o.channel_id, delivered: true })]);
    expect(auditOf('secret_ack').map((a) => JSON.parse(a.detail))).toEqual([expect.objectContaining({ outcome: 'installed', sink: 'env', claimed_by: 'receiver' })]);
    // get/list/wait without a transition write no row of their own (ephemeral: no post-handler audit); a refusal
    // (the get after the close) is audited by execute without any input.
    expect(auditOf('secret_get')).toEqual([]);
    expect(auditOf('secret_list')).toEqual([]);
    const refused = h.core.db.prepare("SELECT outcome, detail FROM audit WHERE op LIKE 'secret_%' AND outcome != 'ok'").all() as { outcome: string; detail: string }[];
    expect(refused.map((x) => [x.outcome, Object.keys(JSON.parse(x.detail)).sort()])).toEqual([['not_found', ['contract', 'route']]]);

    const disk = diskText();
    for (const needle of [VALUE, box.ct, box.enc, Buffer.from(box.ct, 'base64url').toString('latin1')]) {
      expect(disk.includes(needle)).toBe(false);
      expect(h.logs.join('').includes(needle)).toBe(false);
    }
    // The name canary: in the audit (on purpose), nowhere else in the database.
    const auditText = (h.core.db.prepare('SELECT detail FROM audit').all() as { detail: string }[]).map((x) => x.detail).join('\n');
    expect(auditText.includes(NAME)).toBe(true);
    const nonAudit = (h.core.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('audit') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'").all() as { name: string }[])
      .map((t) => JSON.stringify(h.core.db.prepare(`SELECT * FROM "${t.name}"`).all()))
      .join('\n');
    expect(nonAudit.includes(NAME)).toBe(false);
    expect(h.logs.join('').includes(NAME)).toBe(false);
  });

  it('ephemeral: a request_id is refused, never stored, and audit rows carry none', async () => {
    const { r } = await setup();
    const before = (h.core.db.prepare('SELECT count(*) AS n FROM idempotency').get() as { n: number }).n;
    const res = await r.raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot', request_id: 'zqreq-00000001' });
    expect(code(res)).toBe('invalid_input');
    await open(r);
    expect((h.core.db.prepare('SELECT count(*) AS n FROM idempotency').get() as { n: number }).n).toBe(before);
    const rows = h.core.db.prepare("SELECT request_id FROM audit WHERE op LIKE 'secret_%'").all() as { request_id: string | null }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.request_id === null)).toBe(true);
  });
});

describe('secret channel: names', () => {
  it('refuses bad, reserved, duplicate and value-looking names without quoting them, before anything is kept', async () => {
    const { r } = await setup();
    const awsLike = 'AKI' + 'A' + 'Q7X2M9K4R8T1W6Z3';
    for (const bad of ['lower_case', 'PATH', 'LD_PRELOAD', 'GIT_SSH_COMMAND', 'PYTHONPATH', 'NODE_OPTIONS', awsLike, 'A'.repeat(65), '1ABC']) {
      const res = await r.raw('secret_open', { pubkey: key(), names: ['OK_NAME', bad], sender: 'betabot' });
      expect([bad, code(res)]).toEqual([bad, 'invalid_input']);
      expect(res.text.includes(bad)).toBe(false);
    }
    const dup = await r.raw('secret_open', { pubkey: key(), names: ['OK_NAME', 'OK_NAME'], sender: 'betabot' });
    expect(code(dup)).toBe('invalid_input');
    expect(h.core.secrets.channels.size).toBe(0);
    const audit = JSON.stringify(h.core.db.prepare("SELECT detail FROM audit WHERE op = 'secret_open'").all());
    expect(audit.includes(awsLike)).toBe(false);
    expect(h.logs.join('').includes(awsLike)).toBe(false);
  });

  it('bounds: at most 32 names, ttl 60–3600, keys of 32 bytes', async () => {
    const { r } = await setup();
    const many = Array.from({ length: 33 }, (_, i) => `NAME_${i}`);
    expect(code(await r.raw('secret_open', { pubkey: key(), names: many, sender: 'betabot' }))).toBe('invalid_input');
    expect(code(await r.raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot', ttl_seconds: 59 }))).toBe('invalid_input');
    expect(code(await r.raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot', ttl_seconds: 3601 }))).toBe('invalid_input');
    expect(code(await r.raw('secret_open', { pubkey: 'short', names: ['A_KEY'], sender: 'betabot' }))).toBe('invalid_input');
    expect((await open(r, { ttl_seconds: 3600 })).channel_id).toBeTruthy();
  });
});

describe('secret channel: who may exchange (the pair rule)', () => {
  /** alphabot and betabot lose their common inbox: neither can mail the other. */
  function separate(): void {
    removeGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: w.principals.betabot.id });
  }

  it('mutually invisible principals: opening names the other exactly like a non-existent name (whole bodies)', async () => {
    const { r } = await setup();
    separate();
    const pubkey = key();
    const hidden = await r.raw('secret_open', { pubkey, names: ['A_KEY'], sender: 'betabot' });
    const missing = await r.raw('secret_open', { pubkey, names: ['A_KEY'], sender: 'no-such-agent' });
    expect(code(hidden)).toBe('invalid_input');
    expect(envelopeOf(hidden)).toEqual(envelopeOf(missing));
    // Positive control: someone alphabot can mail both ways is accepted.
    expect((await r.call<Opened>('secret_open', { pubkey, names: ['A_KEY'], sender: 'alice' })).channel_id).toBeTruthy();
    // And from the other side.
    const b = w.client('betabot');
    const hidden2 = await b.raw('secret_open', { pubkey, names: ['A_KEY'], sender: 'alphabot' });
    const missing2 = await b.raw('secret_open', { pubkey, names: ['A_KEY'], sender: 'no-such-agent' });
    expect(envelopeOf(hidden2)).toEqual(envelopeOf(missing2));
  });

  it('one direction is not enough: a sender who could not mail the receiver back is refused', async () => {
    const { r } = await setup();
    // betabot keeps a read grant on handoff: still a recipient alphabot can mail, but it can't write alphabot's folder.
    removeGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: w.principals.betabot.id });
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'principal', subjectId: w.principals.betabot.id }, w.principals.alice.id);
    const forR = (await r.call<{ recipients: { name: string }[] }>('handoff_recipients', {})).recipients.map((x) => x.name);
    const forS = (await w.client('betabot').call<{ recipients: { name: string }[] }>('handoff_recipients', {})).recipients.map((x) => x.name);
    // The precondition of this test: exactly one direction holds.
    expect(forR.includes('betabot') !== forS.includes('alphabot')).toBe(true);
    const res = await r.raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot' });
    expect(code(res)).toBe('invalid_input');
    const fromS = await w.client('betabot').raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'alphabot' });
    expect(code(fromS)).toBe('invalid_input');
  });

  it('a bystander gets not_found for a real channel exactly as for a missing one, and an empty list', async () => {
    const { r, other } = await setup();
    const o = await open(r);
    const missingId = randomBytes(16).toString('base64url');
    for (const op of ['secret_get', 'secret_wait', 'secret_cancel'] as const) {
      const real = await other.raw(op, { channel_id: o.channel_id, ...(op === 'secret_wait' ? { wait_seconds: 0 } : {}) });
      const fake = await other.raw(op, { channel_id: missingId, ...(op === 'secret_wait' ? { wait_seconds: 0 } : {}) });
      expect([op, code(real)]).toEqual([op, 'not_found']);
      expect(envelopeOf(real)).toEqual(envelopeOf(fake));
    }
    const sendReal = await send(other, o.channel_id);
    const sendFake = await send(other, missingId);
    expect(envelopeOf(sendReal)).toEqual(envelopeOf(sendFake));
    const ackReal = await other.raw('secret_ack', { channel_id: o.channel_id, outcome: 'installed' });
    const ackFake = await other.raw('secret_ack', { channel_id: missingId, outcome: 'installed' });
    expect(envelopeOf(ackReal)).toEqual(envelopeOf(ackFake));
    expect(await other.call('secret_list', {})).toEqual({ channels: [] });
    // The channel is untouched by all of that.
    expect((await w.client('betabot').call<{ state: string }>('secret_get', { channel_id: o.channel_id })).state).toBe('open');
  });

  it('revoked reachability: a grant removed mid-channel closes it at the next read, for both sides', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    removeGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: w.principals.betabot.id });
    expect(await r.call('secret_list', {})).toEqual({ channels: [] });
    // Restoring the grant does not bring the channel back: it closed `revoked`.
    w.grant('handoff', { principal: 'betabot' }, 'write');
    expect(code(await s.raw('secret_get', { channel_id: o.channel_id }))).toBe('not_found');
    expect(code(await r.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 }))).toBe('not_found');
    expect(auditOf('secret_close').map((a) => JSON.parse(a.detail))).toEqual([expect.objectContaining({ channel: o.channel_id, closed: 'revoked' })]);
  });

  it('revoked reachability during a parked wait: the wait ends not_found and nothing is handed out', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const parked = r.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 2 });
    await new Promise((res) => setTimeout(res, 200));
    removeGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: w.principals.betabot.id });
    expect(code(await parked)).toBe('not_found');
    expect(code(await send(s, o.channel_id))).toBe('not_found');
  });

  it('a disabled receiver or a revoked opening token closes the channel for the sender too', async () => {
    const { r, s } = await setup();
    const o1 = await open(r);
    revokeToken(h.core, w.tokenIds.alphabot, null);
    expect(code(await s.raw('secret_get', { channel_id: o1.channel_id }))).toBe('not_found');
    const fresh = issueToken(h.core, w.principals.alphabot.id, { label: 'second' });
    const r2 = makeClient('rest', h, fresh.token);
    const o2 = await open(r2);
    setDisabled(h.core, getPrincipalById(h.core.db, w.principals.alphabot.id)!, true);
    expect(code(await s.raw('secret_get', { channel_id: o2.channel_id }))).toBe('not_found');
    expect(await s.call('secret_list', {})).toEqual({ channels: [] });
  });

  it('message-only principals (an external agent) can use secret channels; MCP never lists them', async () => {
    const { r } = await setup();
    const alice = w.client('alice');
    await alice.call('admin_principal_create', { name: 'friend-bot', kind: 'agent', trust: 'limited', external: true, owner_label: 'Erin' });
    await alice.call('admin_grant_set', { space: 'handoff', scope: 'space', subject: { type: 'principal', name: 'friend-bot' }, role: 'write' });
    const t = await alice.call<{ token: string }>('admin_token_issue', { principal: 'friend-bot', label: 'test' });
    const ext = makeClient('rest', h, t.token);
    const o = await ext.call<Opened>('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'alphabot' });
    const seen = await r.call<{ receiver: { name: string; external: boolean; owner_label: string | null } }>('secret_get', { channel_id: o.channel_id });
    expect(seen.receiver).toMatchObject({ name: 'friend-bot', external: true, owner_label: 'Erin' });
    const mcp = makeClient('mcp', h, t.token);
    const tools = (await (mcp as unknown as { listTools(): Promise<{ name: string }[]> }).listTools?.()) ?? null;
    if (tools) expect(tools.map((x) => x.name).filter((n) => n.startsWith('secret_'))).toEqual([]);
    const mcpCall = await mcp.raw('secret_list', {});
    expect(mcpCall.body.ok).toBe(false);
  });
});

describe('secret channel: reachable for every principal', () => {
  it('both parties carry their kind (human or agent), as each side sees the other (the sender page button)', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    type Party = { name: string; kind: string };
    type V = { receiver: Party; sender: Party };
    const asSender = await s.call<V>('secret_get', { channel_id: o.channel_id });
    expect([asSender.receiver.kind, asSender.sender.kind]).toEqual(['agent', 'agent']);
    const { createPrincipal } = await import('../../src/core/principals.js');
    const gina = createPrincipal(h.core, { name: 'gina', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: gina.id }, w.principals.alice.id);
    const g = makeClient('rest', h, issueToken(h.core, gina.id, { label: 'g' }).token);
    const o2 = await g.call<Opened>('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'alphabot' });
    const seen = await r.call<V>('secret_get', { channel_id: o2.channel_id });
    expect(seen.receiver).toMatchObject({ name: 'gina', kind: 'human' });
    expect(seen.sender).toMatchObject({ name: 'alphabot', kind: 'agent' });
    expect((await g.call<V>('secret_get', { channel_id: o2.channel_id })).receiver.kind).toBe('human');
  });

  it('a Guest-only person can open a request with someone it can mail', async () => {
    await setup();
    const core = h.core;
    const { createPrincipal } = await import('../../src/core/principals.js');
    const gina = createPrincipal(core, { name: 'gina', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
    setGrant(core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'guest', subjectType: 'principal', subjectId: gina.id }, w.principals.alice.id);
    const g = makeClient('rest', h, issueToken(core, gina.id, { label: 'guest' }).token);
    const mates = (await g.call<{ recipients: { name: string }[] }>('handoff_recipients', {})).recipients.map((x) => x.name);
    expect(mates).toContain('alice');
    const o = await g.call<Opened>('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'alice' });
    expect((await w.client('alice').call<{ receiver: { name: string } }>('secret_get', { channel_id: o.channel_id })).receiver.name).toBe('gina');
    // A people-only UI op stays unknown to it: the admission is for secret_* only.
    expect(code(await g.raw('today', {}))).toBe('not_found');
  });

  it('an agent without the admin capability sees secret_* in its OpenAPI, and MCP tools/list has none', async () => {
    await setup();
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } });
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    const ops = Object.keys(spec.paths).filter((p) => p.includes('/ops/secret_'));
    expect(ops.sort()).toEqual(['secret_ack', 'secret_cancel', 'secret_get', 'secret_list', 'secret_open', 'secret_send', 'secret_wait'].map((n) => `/api/v1/ops/${n}`));
    expect(h.app.executor.advertisedOps({ principal: { id: w.principals.alphabot.id, name: 'alphabot', kind: 'agent', role: 'member', trust: 'limited' } as never, via: 'mcp', ip: null }).filter((o) => o.name.startsWith('secret_'))).toEqual([]);
  });

  it('server-wide limits: 100 open channels, 50 holding ciphertext', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const real = h.core.secrets.channels.get(o.channel_id)!;
    for (let i = 0; i < 49; i++) h.core.secrets.channels.set(`fill${i}`, { ...real, id: `fill${i}`, receiverId: 'nobody', senderId: 'nobody', ct: 'x', state: 'accepted' });
    expect((await send(s, o.channel_id)).body.ok).toBe(true);
    const o2 = await open(r);
    h.core.secrets.channels.set('fill49', { ...real, id: 'fill49', receiverId: 'nobody', senderId: 'nobody', ct: 'x', state: 'accepted' });
    const busy = await send(s, o2.channel_id);
    expect(busy.body.ok ? null : busy.body.error).toMatchObject({ code: 'rate_limited', details: { reason: 'server_busy' } });
    for (let i = 50; i < 98; i++) h.core.secrets.channels.set(`fill${i}`, { ...real, id: `fill${i}`, receiverId: 'nobody', senderId: 'nobody' });
    expect(h.core.secrets.channels.size).toBe(100);
    const full = await w.client('alice-helper').raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'alice' });
    expect(full.body.ok ? null : full.body.error).toMatchObject({ code: 'rate_limited', details: { reason: 'server_busy' } });
  });
});

describe('secret channel: token binding', () => {
  it('another token of the receiver can read the channel but not wait, ack or cancel', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const second = makeClient('rest', h, issueToken(h.core, w.principals.alphabot.id, { label: 'second' }).token);
    expect((await second.call<{ role: string }>('secret_get', { channel_id: o.channel_id })).role).toBe('receiver');
    expect(code(await second.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 }))).toBe('not_found');
    expect(code(await second.raw('secret_cancel', { channel_id: o.channel_id }))).toBe('not_found');
    expect((await send(s, o.channel_id)).body.ok).toBe(true);
    expect(code(await second.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 }))).toBe('not_found');
    expect(code(await second.raw('secret_ack', { channel_id: o.channel_id, outcome: 'installed' }))).toBe('not_found');
    // Nothing was delivered by those attempts: the opening token still gets it first.
    expect(auditOf('secret_wait')).toEqual([]);
    const got = await r.call<{ state: string }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 });
    expect(got.state).toBe('delivered');
  });

  it('a browser session cannot open a channel (the receiver is the CLI in v1)', async () => {
    const { s } = await setup();
    void s;
    const login = await fetch(`${h.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-brain-client': 'test', origin: h.config.origin },
      body: JSON.stringify({ name: 'alice', password: 'correct-horse-battery-staple' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const res = await fetch(`${h.url}/api/v1/ops/secret_open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-brain-client': 'test', origin: h.config.origin, cookie },
      body: JSON.stringify({ pubkey: key(), names: ['A_KEY'], sender: 'betabot' }),
    });
    expect(login.status).toBe(200);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unsupported');
    expect(h.core.secrets.channels.size).toBe(0);
  });
});

describe('secret channel: sender checks', () => {
  it('a wrong receiver, missing or extra names are refused and nothing is accepted', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    expect(code(await send(s, o.channel_id, { receiver: 'alice' }))).toBe('invalid_input');
    expect(code(await send(s, o.channel_id, { names: [NAME] }))).toBe('invalid_input');
    expect(code(await send(s, o.channel_id, { names: [NAME, 'STRIPE_WEBHOOK_SECRET', 'EXTRA_NAME'] }))).toBe('invalid_input');
    expect(code(await send(s, o.channel_id, { names: [NAME, 'OTHER_NAME'] }))).toBe('invalid_input');
    expect((await s.call<{ state: string }>('secret_get', { channel_id: o.channel_id })).state).toBe('open');
    expect(auditOf('secret_send')).toEqual([]);
    // The receiver can't send into its own channel.
    expect(code(await send(r, o.channel_id))).toBe('not_found');
  });
});

describe('secret channel: states, replay, failure (§3.4)', () => {
  it('sender retry: the same ciphertext is accepted again, a different one is a conflict', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const box = sealed();
    expect((await send(s, o.channel_id, box)).body.ok).toBe(true);
    expect((await send(s, o.channel_id, box)).body.ok).toBe(true);
    const other = await send(s, o.channel_id, sealed());
    expect(other.body.ok ? null : other.body.error).toMatchObject({ code: 'conflict', details: { reason: 'already_sent' } });
    expect(auditOf('secret_send')).toHaveLength(1);
  });

  it('a lost response to the receiver: re-delivered until ack; an ack retry with the same outcome is answered again', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const box = sealed();
    await send(s, o.channel_id, box);
    const a = await r.call<{ ct: string }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 });
    const b = await r.call<{ ct: string; state: string }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 });
    expect([a.ct, b.ct, b.state]).toEqual([box.ct, box.ct, 'delivered']);
    expect(auditOf('secret_wait')).toHaveLength(1);
    expect(await r.call('secret_ack', { channel_id: o.channel_id, outcome: 'installed', sink: 'files' })).toEqual({ state: 'closed', outcome: 'installed' });
    expect(await r.call('secret_ack', { channel_id: o.channel_id, outcome: 'installed', sink: 'files' })).toEqual({ state: 'closed', outcome: 'installed' });
    expect(code(await r.raw('secret_ack', { channel_id: o.channel_id, outcome: 'sink_failed' }))).toBe('not_found');
    expect(auditOf('secret_ack')).toHaveLength(1);
    expect(code(await r.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 }))).toBe('not_found');
  });

  it('a parked wait wakes on send; two waits: the newer wins, the older is superseded', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const first = r.call<{ state: string }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 5 });
    await new Promise((res) => setTimeout(res, 150));
    const second = r.call<{ state: string; ct?: string }>('secret_wait', { channel_id: o.channel_id, wait_seconds: 5 });
    expect((await first).state).toBe('superseded');
    await new Promise((res) => setTimeout(res, 150));
    const box = sealed();
    await send(s, o.channel_id, box);
    expect(await second).toMatchObject({ state: 'delivered', ct: box.ct });
  });

  it('an ack before delivery is a conflict; failure outcomes close the channel and are recorded as the receiver’s claim', async () => {
    const { r, s } = await setup();
    const o = await open(r);
    const early = await r.raw('secret_ack', { channel_id: o.channel_id, outcome: 'installed' });
    expect(early.body.ok ? null : early.body.error).toMatchObject({ code: 'conflict', details: { reason: 'not_delivered' } });
    await send(s, o.channel_id);
    await r.call('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 });
    expect(await r.call('secret_ack', { channel_id: o.channel_id, outcome: 'decrypt_failed' })).toEqual({ state: 'closed', outcome: 'decrypt_failed' });
    expect(JSON.parse(auditOf('secret_ack')[0]!.detail)).toMatchObject({ outcome: 'decrypt_failed', sink: null, claimed_by: 'receiver' });
  });

  it('cancel and decline: the receiver cancels any time; the sender declines only before sending, and a parked wait hears it', async () => {
    const { r, s } = await setup();
    const o1 = await open(r);
    const parked = r.call<{ state: string }>('secret_wait', { channel_id: o1.channel_id, wait_seconds: 5 });
    await new Promise((res) => setTimeout(res, 150));
    expect(await s.call('secret_cancel', { channel_id: o1.channel_id })).toEqual({ state: 'closed', outcome: 'declined' });
    expect((await parked).state).toBe('declined');
    // Told again to the opening token on the next wait (the CLI may have been between two waits).
    expect((await r.call<{ state: string }>('secret_wait', { channel_id: o1.channel_id, wait_seconds: 0 })).state).toBe('declined');
    expect(code(await s.raw('secret_get', { channel_id: o1.channel_id }))).toBe('not_found');

    const o2 = await open(r);
    await send(s, o2.channel_id);
    const late = await s.raw('secret_cancel', { channel_id: o2.channel_id });
    expect(late.body.ok ? null : late.body.error).toMatchObject({ code: 'conflict', details: { reason: 'already_sent' } });
    expect(await r.call('secret_cancel', { channel_id: o2.channel_id })).toEqual({ state: 'closed', outcome: 'cancelled' });
    expect(code(await s.raw('secret_get', { channel_id: o2.channel_id }))).toBe('not_found');
    expect(h.core.secrets.channels.size).toBe(0);
  });

  it('expiry: an open channel is gone at its TTL; a delivered one without an ack closes `unknown`', async () => {
    const { r, s } = await setup();
    const o1 = await open(r, { ttl_seconds: 60 });
    const o2 = await open(r, { ttl_seconds: 60 });
    await send(s, o2.channel_id);
    await r.call('secret_wait', { channel_id: o2.channel_id, wait_seconds: 0 });
    h.clock.advance(61_000);
    expect(code(await r.raw('secret_get', { channel_id: o1.channel_id }))).toBe('not_found');
    expect(code(await r.raw('secret_wait', { channel_id: o2.channel_id, wait_seconds: 0 }))).toBe('not_found');
    expect(h.core.secrets.channels.size).toBe(0);
    const closes = auditOf('secret_close').map((a) => JSON.parse(a.detail) as { channel: string; closed: string });
    expect(closes).toEqual(expect.arrayContaining([expect.objectContaining({ channel: o1.channel_id, closed: 'expired' }), expect.objectContaining({ channel: o2.channel_id, closed: 'unknown' })]));
    expect(VALUE.length && diskText().includes(VALUE)).toBe(false);
  });

  it('a restart loses every channel', async () => {
    const { r } = await setup();
    const o = await open(r);
    const twin = await cloneHarness(h);
    extra.push(twin);
    const r2 = makeClient('rest', twin, w.tokens.alphabot);
    expect(code(await r2.raw('secret_wait', { channel_id: o.channel_id, wait_seconds: 0 }))).toBe('not_found');
  });

  it('limits: at most 5 open requests per receiver', async () => {
    const { r } = await setup();
    for (let i = 0; i < 5; i++) await open(r);
    const sixth = await r.raw('secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot' });
    expect(sixth.body.ok ? null : sixth.body.error).toMatchObject({ code: 'quota_exceeded', details: { reason: 'open_requests', limit: 5 } });
  });

  it('the value canary survives no failure path: malformed, refused, cancelled, expired', async () => {
    const { r, s } = await setup();
    const marker = `zqfail${tag}`;
    const malformed = await s.raw('secret_send', { channel_id: 'x', receiver: 'alphabot', names: ['A'], enc: 'bad', ct: Buffer.from(marker).toString('base64url') });
    expect(code(malformed)).toBe('invalid_input');
    const o = await open(r);
    await send(s, o.channel_id, { ...sealed(marker), receiver: 'alice' });
    await send(s, o.channel_id, sealed(marker));
    await r.call('secret_cancel', { channel_id: o.channel_id });
    const o2 = await open(r, { ttl_seconds: 60 });
    await send(s, o2.channel_id, sealed(marker));
    h.clock.advance(61_000);
    await r.raw('secret_list', {});
    const b64 = Buffer.from(marker).toString('base64url');
    const disk = diskText();
    const logs = h.logs.join('');
    for (const needle of [marker, b64]) {
      expect(disk.includes(needle)).toBe(false);
      expect(logs.includes(needle)).toBe(false);
    }
  });
});

describe('secret channel: malformed input keeps no caller text', () => {
  it('an unknown key (a mis-pasted secret as a property name) is in no response, audit row, DB/WAL file or log line', async () => {
    const { r, s } = await setup();
    // Identifier-shaped, so the generic validator would have named it (KEY_RE).
    const keyCanary = `zqkey${tag}`;
    const o = await open(r);
    const inputs: [Client, string, Record<string, unknown>][] = [
      [r, 'secret_open', { pubkey: key(), names: ['A_KEY'], sender: 'betabot', [keyCanary]: 'x' }],
      [s, 'secret_send', { channel_id: o.channel_id, receiver: 'alphabot', names: [NAME, 'STRIPE_WEBHOOK_SECRET'], ...sealed(), [keyCanary]: 1 }],
      [r, 'secret_wait', { channel_id: o.channel_id, wait_seconds: 0, [keyCanary]: true }],
      [r, 'secret_ack', { channel_id: o.channel_id, outcome: 'installed', [keyCanary]: null }],
      [r, 'secret_get', { channel_id: o.channel_id, [keyCanary]: 'x' }],
      [r, 'secret_list', { [keyCanary]: 'x' }],
      [r, 'secret_cancel', { channel_id: o.channel_id, [keyCanary]: 'x' }],
    ];
    for (const [c, op, input] of inputs) {
      const res = await c.raw(op, input);
      expect([op, code(res)]).toEqual([op, 'invalid_input']);
      expect(res.text.includes(keyCanary), op).toBe(false);
      expect(res.body.ok ? null : res.body.error.details).toEqual({ issues: [{ path: 'input', message: 'unknown field' }] });
    }
    // Schema-owned problems are still named, next to the fixed unknown-field issue.
    const mixed = await r.raw('secret_open', { pubkey: 'short', names: ['A_KEY'], sender: 'betabot', [keyCanary]: 'x' });
    expect(mixed.body.ok ? null : mixed.body.error.details).toEqual({ issues: [{ path: 'pubkey', message: 'has an invalid format' }, { path: 'input', message: 'unknown field' }] });
    expect(mixed.text.includes(keyCanary)).toBe(false);
    const audit = JSON.stringify(h.core.db.prepare("SELECT detail FROM audit").all());
    expect(audit.includes(keyCanary)).toBe(false);
    expect(h.core.db.prepare("SELECT detail FROM audit WHERE op = 'secret_open' AND outcome = 'invalid_input'").all().map((x) => JSON.parse((x as { detail: string }).detail).fields)).toEqual([['input'], ['pubkey', 'input']]);
    h.core.db.pragma('wal_checkpoint(PASSIVE)');
    const disk = fs.readdirSync(h.dataDir).filter((f) => f.startsWith('brain.db')).map((f) => fs.readFileSync(path.join(h.dataDir, f)).toString('latin1')).join('\n');
    expect(disk.includes(keyCanary)).toBe(false);
    expect(h.logs.join('').includes(keyCanary)).toBe(false);
    // Positive control: the same key on a non-ephemeral op is still named (behaviour outside secret_* unchanged), so the
    // checks above can see it.
    const plain = await r.raw('whoami', { [keyCanary]: 'x' });
    expect(plain.text.includes(keyCanary)).toBe(true);
  });
});

describe('channel ids', () => {
  it('never start with a dash (the id is a positional CLI argument); 22 base64url characters', async () => {
    const { newChannelId } = await import('../../src/core/secrets/channels.js');
    // A leading '-' has probability 1/64 per id: 5000 ids without one is a certainty for a working guard.
    const ids = Array.from({ length: 5000 }, () => newChannelId());
    expect(ids.filter((id) => id.startsWith('-'))).toEqual([]);
    expect(ids.every((id) => /^[A-Za-z0-9_-]{22}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('defineOp: ephemeral is enforced in the factory', () => {
  const base = {
    summary: 's',
    description: 'd',
    output: z.object({}),
    effect: 'write' as const,
    requires: 'any' as const,
    featureSet: 'brain.write' as const,
    idempotent: false,
    ephemeral: true as const,
    handler: () => ({}),
    isolation: { kind: 'not_applicable' as const, reason: 'test' },
  };
  it('only secret_* names, REST only, strict input without request_id', () => {
    expect(() => defineOp({ ...base, name: 'write_secretly', expose: ['rest'], input: z.object({}).strict() })).toThrow(/only secret_/);
    expect(() => defineOp({ ...base, name: 'secret_open', expose: ['rest', 'mcp'], input: z.object({}).strict() })).toThrow(/REST only/);
    expect(() => defineOp({ ...base, name: 'secret_open', expose: ['rest'], input: z.object({}) })).toThrow(/strict object/);
    expect(() => defineOp({ ...base, name: 'secret_open', expose: ['rest'], input: z.object({ request_id: z.string() }).strict() })).toThrow(/strict object/);
    expect(() => defineOp({ ...base, name: 'secret_open', expose: ['rest'], idempotent: true, input: z.object({}).strict() })).toThrow(/not idempotent/);
    expect(() => defineOp({ ...base, name: 'secret_open', expose: ['rest'], input: z.object({}).strict() })).not.toThrow();
  });
});
