import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

export interface Waiting {
  /** Messages to the viewer not acted on yet (new or updated). */
  messages: number;
  /** Open proposals the viewer sees (own and to decide), as listed by proposal_list. */
  proposals: number;
  /** proposal_list had a further page: the count is a lower bound ("50+"). */
  more: boolean;
  total: number;
}

/**
 * The "waiting for you" count of the Today item, from the existing ops until `today` exists (contract 1.21; W2/W7
 * switch to `today.counts`). The query keys are the v0.4.1 ones, so the screens' invalidations refresh the count.
 */
export function useWaiting(): Waiting {
  const inbox = useQuery({ queryKey: ['handoff', 'in', false], queryFn: () => api.handoffInbox({ box: 'in' }) });
  const props = useQuery({ queryKey: ['proposals', 'open', null, false, 'count'], queryFn: () => api.proposalList({ status: 'open', limit: 50 }) });
  const messages = (inbox.data?.counts.new ?? 0) + (inbox.data?.counts.updated ?? 0);
  const proposals = props.data?.proposals.length ?? 0;
  return { messages, proposals, more: !!props.data?.next_cursor, total: messages + proposals };
}
