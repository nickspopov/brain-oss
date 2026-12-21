// Process hardening for `brain secret …` (design §7): no diagnostic report (it would dump the heap's strings and the
// environment), no inspector, no heap or CPU profiles, and no runtime message that could quote a value.
import inspector from 'node:inspector';
import { SECRET_EXIT, SecretError } from './exit.js';

type Env = Record<string, string | undefined>;

/** Flags that attach a debugger or write the process's memory, profiles or reports to disk. */
const FORBIDDEN = /^--(inspect|debug|heapsnapshot|heap-prof|cpu-prof|prof($|=|-)|perf-|report|diagnostic-dir|expose-internals|trace-uncaught)/;

/** The offending flags (name only, without a value), for tests and the error text. */
export function forbiddenFlags(execArgv: readonly string[], nodeOptions: string | undefined): string[] {
  const all = [...execArgv, ...(nodeOptions ?? '').split(/\s+/).filter(Boolean)];
  return all.filter((a) => FORBIDDEN.test(a)).map((a) => a.split('=')[0]!);
}

/** No diagnostic report on a fatal error, a signal or an uncaught exception; none would include the environment. */
export function disableReports(): void {
  process.report.reportOnFatalError = false;
  process.report.reportOnSignal = false;
  process.report.reportOnUncaughtException = false;
  process.report.excludeEnv = true;
}

export function harden(env: Env): void {
  disableReports();
  const bad = forbiddenFlags(process.execArgv, env.NODE_OPTIONS);
  if (bad.length > 0 || inspector.url() !== undefined) {
    throw new SecretError(SECRET_EXIT.usage, `refusing to run with a debugger, profiler or report flag (${bad.join(', ') || 'inspector active'})`);
  }
  // Whatever escapes the top-level handler (a stray rejection) ends the process with a fixed text, never a stack.
  const fatal = () => {
    process.stderr.write('brain secret: unexpected internal error\n');
    process.exit(SECRET_EXIT.opError);
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
}
