// Server for the Playwright UI smoke: the real app on a temporary
// data directory, the built web/dist, the acceptance-test world (fixtures.ts) and a little content
// for the screens. The port is fixed because the server checks Origin against BRAIN_ORIGIN (CSRF).
// State (the world's test tokens) is written to the SMOKE_STATE file: the smoke writes "as the agent" via REST
// to set up a conflict and proposals. These are throwaway test tokens, not secrets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { setGrant } from '../src/core/grants.js';
import { createPrincipal } from '../src/core/principals.js';
import { loadConfig } from '../src/config.js';
import { buildWorld } from '../test/helpers/fixtures.js';
import type { Harness } from '../test/helpers/harness.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.SMOKE_PORT ?? '7471');
const statePath = process.env.SMOKE_STATE ?? path.join(os.tmpdir(), `brain-smoke-${port}.json`);
/** The smoke projects (desktop and phone) work with different documents on the same server. */
const projects = (process.env.SMOKE_PROJECTS ?? 'desktop,phone').split(',');
const webDir = path.join(root, 'web', 'dist');
if (!fs.existsSync(path.join(webDir, 'index.html'))) {
  console.error(`ui-smoke-server: ${webDir}/index.html is missing: run \`npm run build:web\` first`);
  process.exit(1);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-smoke-'));
const origin = `http://127.0.0.1:${port}`;
const config = loadConfig({
  BRAIN_DEV: '1',
  BRAIN_HOST: '127.0.0.1',
  BRAIN_PORT: String(port),
  BRAIN_ORIGIN: origin,
  BRAIN_DATA_DIR: dataDir,
  BRAIN_WEB_DIR: webDir,
  // Every log line is kept for the secret-value canary scan (/api/smoke-scan); only warnings and up are printed.
  BRAIN_LOG_LEVEL: 'debug',
  BRAIN_BACKGROUND: '0',
  BRAIN_RATE_WRITE: '100000',
  BRAIN_RATE_READ: '100000',
  BRAIN_RATE_SEARCH: '100000',
  BRAIN_RATE_AUTH_FAIL: '100000',
});
const logLines: string[] = [];
const logStream = new Writable({
  write(chunk: Buffer, _enc, done) {
    const text = chunk.toString('utf8');
    logLines.push(text);
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        if ((JSON.parse(line) as { level?: number }).level! >= 40) process.stdout.write(`${line}\n`);
      } catch {
        process.stdout.write(`${line}\n`);
      }
    }
    done();
  },
});
const app = createApp(config, { logStream });
// The world is built with core functions right away; agents write the content via REST after listen.
const w = buildWorld({ core: app.core, url: origin, config } as unknown as Harness);
// Readiness for Playwright (webServer.url): 503 until seeding is done. The address is under /api/ so
// that UI serving doesn't answer it with index.html.
let ready = false;
app.server.get('/api/smoke-ready', async (_req, reply) => reply.code(ready ? 200 : 503).send({ ready }));
/** The secret smoke's canary check: whether a string appears in any log line so far or in the DB files (with the WAL). */
app.server.post('/api/smoke-scan', async (req) => {
  const needle = (req.body as { needle?: unknown }).needle;
  if (typeof needle !== 'string' || needle.length < 8) return { error: 'needle' };
  app.core.db.pragma('wal_checkpoint(PASSIVE)');
  const db = fs
    .readdirSync(dataDir)
    .filter((f) => f.startsWith('brain.db'))
    .some((f) => fs.readFileSync(path.join(dataDir, f)).includes(Buffer.from(needle)));
  return { log: logLines.some((l) => l.includes(needle)), log_lines: logLines.length, db };
});

/** A second person for the secret smoke (Today's card is not theirs). A throwaway test password. */
const BOB_PASSWORD = 'smoke-bob-password-0001';

async function seed(): Promise<void> {
  const bob = createPrincipal(app.core, { name: 'bob', kind: 'human', trust: 'trusted', password: BOB_PASSWORD }, w.principals.alice.id);
  setGrant(app.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: bob.id }, w.principals.alice.id);
  w.grant('recipes', { principal: 'alice-helper' }, 'write');
  const hermes = w.client('alice-helper');
  await hermes.call('write', { space: 'shared', path: 'welcome.md', content: '# Welcome\n\nShared team knowledge.\n', message: 'first note' });
  // A non-admin edit in an executable space: "needs attention".
  await hermes.call('write', { space: 'recipes', path: 'soup.md', content: '# Soup\n\nSimmer for 20 minutes.\n', message: 'soup recipe' });
  for (const p of projects) {
    await hermes.call('write', { space: 'shared', path: `smoke-${p}.md`, content: `# Document ${p}\n\nFirst version.\n`, message: 'create' });
    const plan = await hermes.call<{ doc: { id: string; rev: number } }>('write', { space: 'shared', path: `plan-${p}.md`, content: `# Plan ${p}\n\nstep 1\n`, message: 'plan' });
    // A plain agent proposes by writing where its role is propose (propose is outside the agent core since 1.20).
    w.grant('shared', { principal: 'alice-helper' }, 'propose', { docId: plan.doc.id });
    await hermes.call('write', { space: 'shared', path: `plan-${p}.md`, content: `# Plan ${p}\n\nstep 1\nstep 2\n`, expected_rev: plan.doc.rev, message: `add a step (${p})` });
  }
  fs.writeFileSync(statePath, JSON.stringify({ origin, tokens: { 'alice-assistant': w.tokens['alice-assistant'], alphabot: w.tokens.alphabot }, passwords: { bob: BOB_PASSWORD } }), { mode: 0o600 });
}

async function shutdown(): Promise<void> {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(statePath, { force: true });
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

await app.server.listen({ host: '127.0.0.1', port });
await seed();
ready = true;
console.log(`ui-smoke-server: ${origin}`);
