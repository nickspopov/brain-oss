// Secrets come from stdin (one per line) when it is not a terminal, else from hidden prompts (no echo).
import { CliError, EXIT, usageError } from './exit.js';

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Lines of piped stdin: exactly one per label (a final newline is optional). */
export function splitLines(text: string, labels: string[]): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length !== labels.length || lines.some((l) => l === '')) {
    throw usageError(`expected ${labels.length} non-empty line(s) on stdin: ${labels.join(', then ')}`);
  }
  return lines;
}

function hidden(label: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (err?: CliError) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003' || (ch === '\u0004' && value === '')) return finish(new CliError(EXIT.usage, 'cancelled'));
        if (ch === '\u0004') return finish();
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    process.stderr.write(`${label}: `);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

export async function readSecrets(labels: string[]): Promise<string[]> {
  if (!process.stdin.isTTY) return splitLines(await readAll(process.stdin), labels);
  const out: string[] = [];
  for (const label of labels) {
    const v = await hidden(label);
    if (v === '') throw usageError(`${label}: empty`);
    out.push(v);
  }
  return out;
}
