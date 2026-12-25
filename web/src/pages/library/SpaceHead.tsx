// The head of a space (Library's right pane and the space's other screens): eyebrow · actions · display title ·
// lede · rule tags · the space's sections (Documents · Messages · Members · Settings).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink } from 'react-router';
import { pinSpace, type Home } from '../../api/library';
import type { SpaceInfo } from '../../api/types';
import { hasRules, SpaceBadges } from '../../components/SpaceBadges';
import { tx } from '../../i18n';
import { useAvatarOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { Banner } from '../../ui/Banner';
import { Button, ButtonLink } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { errorText, InlineError } from '../../ui/InlineError';
import { Menu, MENU_ITEM } from '../../ui/Menu';

const t = tx.library.space;

export function canWrite(info: SpaceInfo): boolean {
  return info.role === 'write' || info.role === 'admin' || info.role === 'propose';
}

export function SpaceHead({
  info,
  home,
  isAdmin,
  pinsAvailable,
  onUpload,
}: {
  info: SpaceInfo;
  home: Home | undefined;
  isAdmin: boolean;
  pinsAvailable: boolean;
  onUpload?: () => void;
}) {
  const qc = useQueryClient();
  const avatarOf = useAvatarOf();
  const space = info.slug;
  const pin = useMutation({
    mutationFn: () => pinSpace({ space, pinned: !info.pinned }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['spaces'] }),
  });
  const title = home ? tx.library.list.homeOf(home.name) : info.name;
  return (
    <header>
      <div className="sp-top">
        <div className="eyebrow">
          {home ? (
            <>
              <span>{t.homeEyebrow}</span>
              <Link className="link" to={routes.person(home.of)}>
                <Avatar {...avatarOf(home.of)} size="s" />
                {home.name}
              </Link>
            </>
          ) : (
            <span>{info.archived ? t.eyebrowArchived : t.eyebrow}</span>
          )}
        </div>
        <div className="acts">
          {pinsAvailable && !info.archived && (
            <Button variant="quiet" onClick={() => pin.mutate()} busy={pin.isPending} aria-pressed={!!info.pinned}>
              {info.pinned ? t.unpin : t.pin}
            </Button>
          )}
          {canWrite(info) && !info.archived && (
            <ButtonLink to={routes.newDoc(space)} icon="plus">
              {tx.spacePage.newDocument}
            </ButtonLink>
          )}
          <Menu label={tx.spacePage.more} button={<Icon name="more" />} buttonClass="ib">
            {(close) => (
              <>
                {onUpload && canWrite(info) && !info.archived && (
                  <button
                    role="menuitem"
                    type="button"
                    className={MENU_ITEM}
                    onClick={() => {
                      onUpload();
                      close();
                    }}
                  >
                    {tx.spacePage.uploadFile}
                  </button>
                )}
                <Link role="menuitem" className={MENU_ITEM} to={routes.feed({ space })}>
                  {tx.spacePage.feed}
                </Link>
                <Link role="menuitem" className={MENU_ITEM} to={routes.trash(space)}>
                  {tx.spacePage.trash}
                </Link>
                <Link role="menuitem" className={MENU_ITEM} to={routes.exportSpace(space)}>
                  {tx.spacePage.export}
                </Link>
              </>
            )}
          </Menu>
        </div>
      </div>
      <h1 className="display">{title}</h1>
      {info.description && <p className="lede">{info.description}</p>}
      {hasRules(info) && (
        <div className="sp-rules">
          <SpaceBadges space={info} />
        </div>
      )}
      {pin.isError && <InlineError message={`${t.pinFailed}: ${errorText(pin.error)}`} />}
      {info.archived && <Banner icon="archive">{t.archivedBanner}</Banner>}
      {(info.inbox || isAdmin) && (
        <nav aria-label={tx.spacePage.tabsLabel} className="space-tabs">
          <NavLink to={routes.space(space)} end>
            {tx.spacePage.tabs.documents}
          </NavLink>
          {info.inbox && <NavLink to={routes.spaceConversations(space)}>{tx.spacePage.tabs.messages}</NavLink>}
          {isAdmin && (
            <>
              <NavLink to={routes.spaceMembers(space)}>{tx.spacePage.tabs.members}</NavLink>
              <NavLink to={routes.spaceSettings(space)}>{tx.spacePage.tabs.settings}</NavLink>
            </>
          )}
        </nav>
      )}
    </header>
  );
}
