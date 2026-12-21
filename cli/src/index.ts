// Entry of brain.mjs: one top-level handler that prints fixed texts only, never an exception's message.
import { main } from './commands.js';
import { CliError, EXIT } from './exit.js';
import { printErr } from './output.js';

main(process.argv.slice(2), process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof CliError) {
      printErr(`brain: ${err.message}\n`);
      process.exitCode = err.exitCode;
    } else {
      printErr('brain: unexpected internal error\n');
      process.exitCode = EXIT.opError;
    }
  },
);
