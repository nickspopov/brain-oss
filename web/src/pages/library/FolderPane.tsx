// A folder of a space at its own address (`/s/:space/d/<folder>`): what the reader sees in it, as the space's tree does.
import { Link } from 'react-router';
import { Tree } from '../../components/Tree';
import { tx } from '../../i18n';
import { baseName } from '../../lib/format';
import { routes } from '../../lib/routes';
import { PageHead } from '../../ui/PageHead';

export function FolderPane({ space, folder, spaceName }: { space: string; folder: string; spaceName: string }) {
  return (
    <div className="lib-main">
      <PageHead
        eyebrow={
          <Link className="link" to={routes.space(space)}>
            {spaceName}
          </Link>
        }
        title={baseName(folder)}
      />
      <section>
        <Tree space={space} root={folder} label={tx.library.folder.label(folder)} />
      </section>
    </div>
  );
}
