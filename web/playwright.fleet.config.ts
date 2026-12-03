// Screenshot tour on the fleet seed (scripts/fleet-server.ts): the main screens as the owner, at desktop
// 1440×900 and phone 390×844, both @2x, light and dark. Run with `npm run screenshots:fleet` from the
// repository root; PNGs and INDEX.md land in SHOTS_OUT (default artifacts/screenshots-fleet/), one folder per project,
// and the overflow probe's report (spec §5.3) in SHOTS_OUT/probe-report.txt.
//   SHOTS_STATE=quiet   the quiet-state seed (nothing waits for the owner) and its short tour, folders quiet-<project>
//   SHOTS_PROBE=report  list overflow findings without failing the run (default `fail`; `off` skips the probe)
// The seed's state file (origin, clock, passwords) is passed in SHOTS_STATE_FILE.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.SHOTS_PORT ?? String(21000 + (process.pid % 20000)));
process.env.SHOTS_PORT = String(PORT);
const VARIANT = process.env.SHOTS_STATE ?? 'normal';
if (VARIANT !== 'normal' && VARIANT !== 'quiet') throw new Error(`SHOTS_STATE must be normal or quiet, not ${VARIANT}`);
process.env.SHOTS_STATE = VARIANT;
const PROBE = process.env.SHOTS_PROBE ?? 'fail';
if (PROBE !== 'fail' && PROBE !== 'report' && PROBE !== 'off') throw new Error(`SHOTS_PROBE must be fail, report or off, not ${PROBE}`);
process.env.SHOTS_PROBE = PROBE;
const STATE_FILE = process.env.SHOTS_STATE_FILE ?? path.join(os.tmpdir(), `brain-fleet-${PORT}-${process.pid}.json`);
process.env.SHOTS_STATE_FILE = STATE_FILE;
process.env.SHOTS_OUT ??= path.resolve(import.meta.dirname, '..', 'artifacts', 'screenshots-fleet');

function chromium(): string | undefined {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? process.env.BRAIN_CHROMIUM;
  if (fromEnv) return fromEnv;
  const candidates = ['/usr/bin/chromium', '/usr/lib/chromium/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return candidates.find((p) => fs.existsSync(p));
}
const executablePath = chromium();
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 };
const phone = { ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, defaultBrowserType: 'chromium' as const };

export default defineConfig({
  testDir: 'screenshots',
  testMatch: 'fleet.spec.ts',
  timeout: 900_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  globalTeardown: './screenshots/fleet-report.ts',
  outputDir: 'test-results/screenshots-fleet',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    locale: 'en-US',
    timezoneId: 'Europe/Madrid',
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [
    { name: 'desktop-light', use: { ...desktop, colorScheme: 'light' } },
    { name: 'desktop-dark', use: { ...desktop, colorScheme: 'dark' } },
    { name: 'phone-light', use: { ...phone, colorScheme: 'light' } },
    { name: 'phone-dark', use: { ...phone, colorScheme: 'dark' } },
  ],
  webServer: {
    command: 'npx tsx scripts/fleet-server.ts',
    cwd: '..',
    url: `http://127.0.0.1:${PORT}/api/shots-ready`,
    timeout: 300_000,
    reuseExistingServer: false,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { SHOTS_PORT: String(PORT), SHOTS_STATE_FILE: STATE_FILE, SHOTS_STATE: VARIANT },
  },
});
