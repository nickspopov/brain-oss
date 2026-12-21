// `brain secret request` against its local deadline (design §3.4, §7): these cases take the minimum TTL (60 s), so they
// run side by side in one test. Each receiver goes through its own proxy:
//   - nobody sends: exit 9 at the deadline;
//   - the delivery reaches the receiver only after its deadline: nothing decrypted or written, exit 9;
//   - every ack is lost: installed, retried until the deadline, exit 7;
//   - the server becomes unreachable mid-wait: retried until the deadline, exit 8 (never the generic 4).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureCliBundle, runCli, startCli, type CliRun } from '../helpers/cli-bundle.js';
import { CHANNEL, envFile, expectNowhere, NAME, request, sealedOf, secretWorld, sendArgs, startProxy, VALUE, type Proxy, type SecretWorld } from '../helpers/secret-cli.js';

let sw: SecretWorld;
const proxies: Proxy[] = [];
beforeAll(async () => {
  ensureCliBundle();
  sw = await secretWorld();
});
afterAll(async () => {
  for (const p of proxies) await p.close();
  await sw.close();
});

const NAMES = [NAME];
const FILE = envFile([[NAME, VALUE]]);

describe('brain secret request: the local deadline', () => {
  it('expiry, a late delivery, lost acks and an unreachable server: exits 9, 9, 7, 8', { timeout: 180_000 }, async () => {
    const dir = sw.sinkDir();
    const dest = (n: string) => path.join(dir, `${n}.env`);
    // Every wait answer of the late proxy (the delivery included) arrives 62 s from now, after its receiver's deadline.
    const lateUntil = Date.now() + 62_000;
    const late = await startProxy(sw.h.url, (op) => (op === 'secret_wait' ? { delayUntil: lateUntil } : 'pass'));
    const noAck = await startProxy(sw.h.url, (op) => (op === 'secret_ack' ? 'drop' : 'pass'));
    const gone = await startProxy(sw.h.url);
    const plain = await startProxy(sw.h.url);
    proxies.push(late, noAck, gone, plain);
    const opts = (url: string) => ({ env: sw.env('alphabot', url), timeoutMs: 150_000 });

    const started = Date.now();
    const expiry = startCli(request(NAMES, `env:${dest('expiry')}`, '1m'), opts(plain.url));
    const lateR = startCli(request(NAMES, `env:${dest('late')}`, '1m'), opts(late.url));
    const ackR = startCli(request(NAMES, `env:${dest('ack')}`, '1m'), opts(noAck.url));
    const goneR = startCli(request(NAMES, `env:${dest('gone')}`, '1m'), opts(gone.url));
    const ids = await Promise.all([lateR, ackR, goneR, expiry].map(async (p) => (await p.waitStderr(CHANNEL))[1]!));
    // The senders go through a recording proxy too, so their ciphertexts are among the canaries.
    const sender = sw.env('betabot', plain.url);
    const sent: CliRun[] = [];
    for (const id of ids.slice(0, 2)) sent.push(await runCli(sendArgs(id, NAMES), { env: sender, input: FILE }));
    for (const s of sent) expect(s.code, s.stderr).toBe(0);
    gone.cutAll();

    const [lateDone, ackDone, goneDone, expiryDone] = await Promise.all([lateR.done, ackR.done, goneR.done, expiry.done]);
    const elapsed = Date.now() - started;

    expect([expiryDone.code, expiryDone.stderr.trim().split('\n').pop()]).toEqual([9, 'brain secret: the request expired here before anything arrived; nothing was written']);
    expect([lateDone.code, lateDone.stderr.trim().split('\n').pop()]).toEqual([9, 'brain secret: the secrets arrived after the local deadline; nothing was decrypted or written']);
    expect(fs.existsSync(dest('late'))).toBe(false);
    expect(ackDone.code, ackDone.stderr).toBe(7);
    expect(ackDone.stdout).toBe(`${NAME} → ${dest('ack')} (new, 0600) from betabot\n`);
    expect(ackDone.stderr).toContain('installed, but the server did not confirm the ack');
    expect(fs.readFileSync(dest('ack'), 'utf8')).toBe(`${NAME}='${VALUE}'\n`);
    expect(noAck.bodies.filter((b) => b.op === 'secret_ack').length).toBeGreaterThan(3);
    expect([goneDone.code, goneDone.stderr.trim().split('\n').pop()]).toEqual([8, 'brain secret: channel lost or server unreachable']);
    expect(fs.existsSync(dest('gone'))).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['ack.env']);
    expect(elapsed).toBeGreaterThan(55_000);
    expectNowhere(sw.h, [lateDone, ackDone, goneDone, expiryDone, ...sent], [VALUE, ...proxies.flatMap(sealedOf)]);
    expect(sealedOf(plain).length).toBe(6);
  });
});
