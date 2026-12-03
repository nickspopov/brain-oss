import { tx } from '../i18n';
import { IconButton } from './IconButton';

/**
 * Path (`.path` > `.h` + `.t`): one line with a middle ellipsis — the folders shrink first, the file name last; the full
 * path is in the title and in the copy. A path is never the only identifier (the title is shown too).
 */
export function Path({ path, copy = true }: { path: string; copy?: boolean }) {
  const i = path.lastIndexOf('/');
  const head = i === -1 ? '' : path.slice(0, i + 1);
  const tail = i === -1 ? path : path.slice(i + 1);
  return (
    <span className="path" title={path}>
      <span className="pt">
        {head && <span className="h">{head}</span>}
        <span className="t">{tail}</span>
      </span>
      {copy && <IconButton icon="copy" label={tx.ui.copyPath} onClick={() => void navigator.clipboard?.writeText(path)} />}
    </span>
  );
}
