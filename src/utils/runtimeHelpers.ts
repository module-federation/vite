/**
 * Locates the `helpers` module that belongs to a federation runtime implementation.
 */
import * as path from 'node:path';
import { normalizePathForImport } from './buildPaths';

// `<dir>/index.js` runtime entry, captured as (directory, extension) so the
// sibling `helpers` module can be addressed with the same extension.
const RUNTIME_INDEX_ENTRY_RE = /^(.*[\\/])index(\.[cm]?js)$/;
const TRAILING_SLASH_RE = /\/$/;

export function getRuntimeHelpersImplementation(runtimeImplementation: string): string {
  const indexEntryMatch = RUNTIME_INDEX_ENTRY_RE.exec(runtimeImplementation);
  if (indexEntryMatch) {
    return normalizePathForImport(`${indexEntryMatch[1]}helpers${indexEntryMatch[2]}`);
  }

  const extension = path.extname(runtimeImplementation);
  if (extension) {
    return normalizePathForImport(
      path.join(path.dirname(runtimeImplementation), `helpers${extension}`)
    );
  }

  if (path.isAbsolute(runtimeImplementation) || runtimeImplementation.startsWith('.')) {
    return normalizePathForImport(path.join(runtimeImplementation, 'helpers'));
  }

  return `${runtimeImplementation.replace(TRAILING_SLASH_RE, '')}/helpers`;
}
