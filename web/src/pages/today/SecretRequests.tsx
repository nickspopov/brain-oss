// Today's "Secret requests" (design §6): open channels where you are the named sender, from `secret_list`. Send is a hard
// navigation to the separate sender page `/secrets/:id` (its own bundle and CSP), never a route of this app. Absent when
// nothing is asked of you or the server has no secret channels.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { secretDecline, secretList } from '../../api/today';
import { tx } from '../../i18n';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { InlineError } from '../../ui/InlineError';
import { SectionHeader } from '../../ui/SectionHeader';

const t = tx.today;
const KEY = ['today', 'secrets'];

export function SecretRequests() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: KEY, queryFn: secretList, refetchInterval: 30_000 });
  const decline = useMutation({ mutationFn: secretDecline, onSettled: () => void qc.invalidateQueries({ queryKey: KEY }) });
  const mine = (q.data?.channels ?? []).filter((c) => c.role === 'sender' && c.state === 'open');
  if (mine.length === 0) return null;
  const now = Date.now();
  return (
    <section aria-labelledby="today-secrets" className="today-block">
      <SectionHeader id="today-secrets" label={t.secretRequests} count={mine.length} />
      {decline.isError && <InlineError message={t.secretDeclineFailed} />}
      <Card as="ul" flush className="today-rows">
        {mine.map((c) => (
          <li key={c.channel_id}>
            <div className="r today-secret">
              <span className="b">
                <span className="ti c2">
                  {t.secretTo(c.receiver.name)}
                  {c.receiver.external && <span className="dim"> · {t.secretExternal}</span>}
                </span>
                <span className="me t1">
                  {c.names.join(', ')} · {t.secretLeft(Date.parse(c.expires_at) - now)}
                </span>
              </span>
              <span className="today-secret-acts">
                <a className="btn primary" href={`/secrets/${encodeURIComponent(c.channel_id)}`}>
                  {t.secretSend}
                </a>
                <Button busy={decline.isPending && decline.variables === c.channel_id} onClick={() => decline.mutate(c.channel_id)}>
                  {t.secretDecline}
                </Button>
              </span>
            </div>
          </li>
        ))}
      </Card>
    </section>
  );
}
