// Capacity of byte transfers in flight (media design, Astra R1 blocker 3). A gate holds a total (bytes or streams) and
// a count per principal; a slot is taken after authentication and before any body byte is read or sent, and
// released exactly once when the response finishes or the connection closes.

export interface TransferLimits {
  /** Upload bodies being received, all principals together, in bytes declared by Content-Length (BRAIN_UPLOAD_INFLIGHT_MB). */
  uploadInflightBytes: number;
  /** Uploads one principal may have in flight. */
  uploadsPerPrincipal: number;
  /** Time for the whole upload body to arrive; then the socket is destroyed. */
  uploadBodyMs: number;
  /** Body streams (doc_raw) being sent, all principals together. */
  streamsGlobal: number;
  streamsPerPrincipal: number;
  /** A body stream's socket idle this long is destroyed. */
  streamIdleMs: number;
}

export const DEFAULT_TRANSFER: Omit<TransferLimits, 'uploadInflightBytes'> = {
  uploadsPerPrincipal: 2,
  uploadBodyMs: 120_000,
  streamsGlobal: 16,
  streamsPerPrincipal: 4,
  streamIdleMs: 60_000,
};

/** Wait suggested to a caller refused for capacity. */
export const CAPACITY_RETRY_MS = 1000;

export class Gate {
  private used = 0;
  private readonly byKey = new Map<string, number>();

  constructor(
    private readonly capacity: number,
    private readonly perKey: number,
  ) {}

  /** Takes `units` of the total and one slot of `key`; returns the release (idempotent), or undefined when full. */
  acquire(key: string, units: number): (() => void) | undefined {
    const held = this.byKey.get(key) ?? 0;
    if (held >= this.perKey || this.used + units > this.capacity) return undefined;
    this.used += units;
    this.byKey.set(key, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.used -= units;
      const left = (this.byKey.get(key) ?? 1) - 1;
      if (left > 0) this.byKey.set(key, left);
      else this.byKey.delete(key);
    };
  }

  /** Units and slots in use (tests). */
  inUse(): { units: number; slots: number } {
    let slots = 0;
    for (const n of this.byKey.values()) slots += n;
    return { units: this.used, slots };
  }
}

/** The process's transfer gates and their limits (created once per app; tests read the gates' use). */
export interface Transfer {
  limits: TransferLimits;
  uploads: Gate;
  streams: Gate;
}

export function createTransfer(limits: TransferLimits): Transfer {
  return {
    limits,
    uploads: new Gate(limits.uploadInflightBytes, limits.uploadsPerPrincipal),
    streams: new Gate(limits.streamsGlobal, limits.streamsPerPrincipal),
  };
}
