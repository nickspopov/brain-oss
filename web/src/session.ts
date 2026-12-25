import { useQuery, type QueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api/client';
import type { SessionPrincipal } from './api/types';

export const SESSION_KEY = ['session'] as const;

/** The currently signed-in human, or `null`. */
export async function fetchSession(): Promise<SessionPrincipal | null> {
  try {
    return (await api.session()).principal;
  } catch (err) {
    if (err instanceof ApiError && err.code === 'unauthenticated') return null;
    throw err;
  }
}

/**
 * The session expired or was revoked: show login and forget the data. The session's own query stays, because the app
 * watches it: removed (`clear()`), it would tell nobody, and the old screen would stay.
 */
export function endSession(qc: QueryClient): void {
  qc.setQueryData(SESSION_KEY, null);
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
}

export function useSession() {
  return useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession, staleTime: Infinity, retry: false });
}
