// Uploads by drag-and-drop (Library) and drop/paste (editor), on top of `PUT /api/v1/files` (api.upload). A new path is
// always `expected_rev: 0`: an existing document is never overwritten blindly (Library offers the revision-checked
// replace of UploadForm; the editor picks a free name instead).
import { api } from '../api/client';
import type { WriteOut } from '../api/types';
import { tx } from '../i18n';
import { asConflict, joinPath, newRequestId } from './edit';

/** Extensions shown inline by a markdown embed (`![…](…)`); everything else is linked. */
const EMBED_RE = /\.(?:png|jpe?g|gif|webp|svg|mp4|webm)$/i;

/** `name.ext` → `name-n.ext` (before the last extension; a leading dot is part of the name). */
export function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
}

/** Text for a Markdown link label: `\ [ ] ( ) * _` and backticks are escaped, line breaks become spaces. */
export function escapeLabel(label: string): string {
  return label.replace(/[\r\n]+/g, ' ').replace(/[\\[\]()*_`]/g, '\\$&');
}

/** A Markdown link (or embed, for images and video) from a document to a file in the same folder. */
export function fileLink(name: string): string {
  // Parentheses too: encodeURIComponent keeps them, and an unbalanced one would end the link early.
  const target = name
    .split('/')
    .map((s) => encodeURIComponent(s).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/');
  return `${EMBED_RE.test(name) ? '!' : ''}[${escapeLabel(name)}](${target})`;
}

/**
 * Uploads `file` into `folder` as a new document: under its own name, or on `already_exists` the first free of
 * `name-2` … `name-9`. Resolves to the result and the name used; `null` when all ten names are taken.
 */
export async function uploadNew(space: string, folder: string, file: File): Promise<{ res: WriteOut; name: string } | null> {
  for (let n = 1; n <= 9; n++) {
    const name = n === 1 ? file.name : numbered(file.name, n);
    try {
      const res = await api.upload({ space, path: joinPath(folder, name), file, expected_rev: 0, message: tx.upload.message(name), request_id: newRequestId() });
      return { res, name };
    } catch (err) {
      if (asConflict(err)?.reason !== 'already_exists') throw err;
    }
  }
  return null;
}
