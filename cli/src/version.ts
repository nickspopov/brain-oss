import pkg from '../package.json' with { type: 'json' };

export const VERSION: string = pkg.version;

/** Sent on every request; the server audits such REST calls with route `cli`. */
export const CLIENT_HEADER = `cli/${VERSION}`;
