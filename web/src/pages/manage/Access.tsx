// Who can see… (/manage/access, spec §2.1): pick an agent or a person, then every space it can see in plain words with
// "Why?" (admin_access_explain), adding it to a space, and the check for one document or folder. The old
// /admin/explain?principal=x lands here with that principal picked.
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { admin } from '../../api/client';
import { AdminFrame } from '../../components/admin';
import { tx } from '../../i18n';
import { ErrorView, Spinner } from '../../ui/InlineError';
import { Avatar } from '../../ui/Avatar';
import { Picker } from '../../ui/Picker';
import { AccessTab } from './AgentsAdmin';

const t = tx.manage.access;

export function AccessPage() {
  const [params, setParams] = useSearchParams();
  const name = params.get('principal') ?? '';
  const q = useQuery({ queryKey: ['admin', 'principals'], queryFn: () => admin.principalList(true) });
  const all = (q.data?.principals ?? []).filter((p) => p.kind !== 'system');
  const p = all.find((x) => x.name === name);
  const options = all
    .filter((x) => !x.disabled || x.name === name)
    .map((x) => ({
      value: x.name,
      label: x.display_name || x.name,
      sub: x.display_name && x.display_name !== x.name ? x.name : undefined,
      lead: <Avatar id={x.name} name={x.display_name || x.name} size="s" person={x.kind === 'human'} ext={!!x.external} off={x.disabled} />,
    }));
  return (
    <AdminFrame title={p ? t.titleFor(p.display_name || p.name) : t.title} lede={t.lede}>
      <div style={{ maxWidth: 'var(--form-w)' }}>
        <Picker
          label={t.who}
          options={options}
          value={name}
          placeholder={t.pick}
          empty={t.none}
          loading={q.isPending}
          loadingLabel={t.loading}
          icon="people"
          onChange={(v) => setParams(new URLSearchParams({ principal: v }), { replace: true })}
        />
      </div>
      {q.isPending && name !== '' && <Spinner />}
      {q.isError && <ErrorView error={q.error} />}
      {q.data && name !== '' && !p && <ErrorView error={{ code: 'not_found' }} />}
      {p && <AccessTab key={p.id} p={p} />}
    </AdminFrame>
  );
}
