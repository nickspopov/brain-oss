// The agent-facing guides (docs/connect) send agents only to operations an agent without the admin capability can
// call: the agent core (contract 1.20) or the curator tools. admin_* operations appear there as operator steps.
// Everything else in the registry (spaces, changes, diff, export, restore, propose, proposal_* …) answers an agent
// like an unknown operation, so a guide must not tell an agent to call it.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_TOOLS, CURATOR_TOOLS } from '../../src/ops/orient.js';
import { listOps } from '../../src/ops/registry.js';

const DIR = path.resolve(import.meta.dirname, '../../docs/connect');

describe('agent-facing docs', () => {
  it('mention no operation outside the agent core, except admin_* (operator steps) and curator tools', () => {
    const closed = new Set(
      listOps()
        .filter((o) => o.requires !== 'admin' && o.requires !== 'superadmin' && !CORE_TOOLS.has(o.name) && !CURATOR_TOOLS.has(o.name))
        .map((o) => o.name),
    );
    expect(closed.has('changes')).toBe(true);
    const found: string[] = [];
    for (const f of fs.readdirSync(DIR).filter((n) => n.endsWith('.md'))) {
      fs.readFileSync(path.join(DIR, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const m of line.matchAll(/`([a-z_]+)(?:\(|`)/g)) if (closed.has(m[1]!)) found.push(`${f}:${i + 1}: ${m[1]}`);
        });
    }
    expect(found).toEqual([]);
  });
});
