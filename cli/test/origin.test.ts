import { describe, expect, it } from 'vitest';
import { CliError } from '../src/exit.js';
import { parseOrigin } from '../src/origin.js';

function refusal(raw: string): CliError {
  try {
    parseOrigin(raw, '--url');
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  }
  throw new Error(`accepted: ${raw}`);
}

describe('parseOrigin', () => {
  it('accepts an https origin and loopback http, returning the canonical origin', () => {
    expect(parseOrigin('https://brain.example.com', '--url')).toBe('https://brain.example.com');
    expect(parseOrigin('https://Brain.Example.com:8443/', '--url')).toBe('https://brain.example.com:8443');
    expect(parseOrigin('https://brain.example.com:443', '--url')).toBe('https://brain.example.com');
    expect(parseOrigin('http://127.0.0.1:7460', '--url')).toBe('http://127.0.0.1:7460');
    expect(parseOrigin('http://localhost:7460/', '--url')).toBe('http://localhost:7460');
    expect(parseOrigin('http://[::1]:7460', '--url')).toBe('http://[::1]:7460');
  });

  it('refuses plain http off loopback with exit 2', () => {
    for (const raw of ['http://brain.example.com', 'http://10.0.0.5:7460', 'http://127.0.0.2', 'http://localhost.example.com']) {
      const e = refusal(raw);
      expect(e.exitCode).toBe(2);
      expect(e.message).toContain('plain http://');
    }
  });

  it('refuses userinfo, query, fragment, a path and other schemes, without repeating the value', () => {
    const cases = [
      'https://alice:hunter2-not-real@brain.example.com',
      'https://hunter2-not-real@brain.example.com',
      'https://brain.example.com/?token=hunter2-not-real',
      'https://brain.example.com/?',
      'https://brain.example.com/#hunter2-not-real',
      'https://brain.example.com/mcp/v1',
      'https://brain.example.com/hunter2-not-real/',
      'ftp://brain.example.com',
      'file:///etc/hunter2-not-real',
      'hunter2-not-real',
      '',
    ];
    for (const raw of cases) {
      const e = refusal(raw);
      expect(e.exitCode, raw).toBe(2);
      expect(e.message, raw).not.toContain('hunter2');
      expect(e.message.startsWith('--url')).toBe(true);
    }
  });
});
