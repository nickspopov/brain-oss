// Global teardown of the fleet tour: one probe-report.txt over all projects of the run (spec §5.3), from the
// per-project reports fleet.spec.ts writes. Normal seed → SHOTS_OUT/probe-report.txt, quiet seed → probe-report-quiet.txt.
import fs from 'node:fs';
import path from 'node:path';

export default function report(): void {
  const out = process.env.SHOTS_OUT;
  if (!out || !fs.existsSync(out) || process.env.SHOTS_PROBE === 'off') return;
  const quiet = process.env.SHOTS_STATE === 'quiet';
  const parts: string[] = [];
  let bad = 0;
  let info = 0;
  for (const d of fs.readdirSync(out).sort()) {
    if (d.startsWith('quiet-') !== quiet) continue;
    const f = path.join(out, d, 'probe-report.txt');
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    bad += Number(/^TOTAL overflow findings[^:]*: (\d+)/m.exec(text)?.[1] ?? 0);
    info += Number(/^Policy truncations[^:]*: (\d+)/m.exec(text)?.[1] ?? 0);
    parts.push(`=== ${d} ===`, text);
  }
  if (!parts.length) return;
  const head = [
    `Overflow probe — fleet tour${quiet ? ' (quiet seed)' : ''} — ${parts.length / 2} projects — rules in web/screenshots/overflow-probe.js (spec §5.2)`,
    `TOTAL overflow findings (P/X/B/W/T/O/V): ${bad}`,
    `Policy truncations listed for review (E ellipsis, C clamp): ${info}`,
    '',
  ];
  fs.writeFileSync(path.join(out, quiet ? 'probe-report-quiet.txt' : 'probe-report.txt'), [...head, ...parts].join('\n'));
}
