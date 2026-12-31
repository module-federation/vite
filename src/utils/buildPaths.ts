import * as nodePath from 'node:path';

/**
 * Rebase an import path for a bootstrap file that moved from root into `dir`.
 *
 * When entryFileNames places entries in a subdirectory (e.g. `static/js/`),
 * the bootstrap file moves there too. Paths that resolved from the HTML root
 * must resolve from the new directory instead.
 *
 * Cases: `/static/js/hostInit.js` → `./hostInit.js` (strip dir prefix)
 *        `./src/main.tsx`          → `../../src/main.tsx` (climb back up for each dir level)
 *        `https://cdn.example.com` → unchanged         (absolute URL)
 */
export function rebaseImport(importSrc: string, dir: string): string {
  if (!dir) return importSrc;

  if (isAbsoluteUrl(importSrc)) return importSrc;

  const normalizedDir = dir.replace(/^\/+|\/+$/g, '');
  if (!normalizedDir) return importSrc;

  const stripDirPrefix = (src: string, prefix: string) => {
    if (src === prefix) return '';
    if (src.startsWith(prefix + '/')) return src.slice(prefix.length);
  };

  const absoluteRemainder = stripDirPrefix(importSrc, '/' + normalizedDir);
  if (absoluteRemainder !== undefined) {
    const remainder = absoluteRemainder.replace(/^\/+/, '');
    return remainder ? './' + remainder : './';
  }

  const relativeRemainder = stripDirPrefix(importSrc, normalizedDir);
  if (relativeRemainder !== undefined) {
    const remainder = relativeRemainder.replace(/^\/+/, '');
    return remainder ? './' + remainder : './';
  }

  // A dot segment in output.chunkFileNames does not add a directory level.
  const upLevels = normalizedDir.split('/').filter((segment) => segment && segment !== '.').length;
  const prefix = upLevels > 0 ? '../'.repeat(upLevels) : './';

  if (importSrc.startsWith('./')) {
    return prefix + importSrc.slice('./'.length);
  }
  if (importSrc.startsWith('/')) {
    return prefix + importSrc.slice('/'.length);
  }

  return prefix + importSrc;
}

export function normalizePathForImport(path: string): string {
  return path.replace(/\\/g, '/');
}

/**
 * Resolves a relative import of an expose, share or runtime plugin against the Vite root, as
 * Vite cannot resolve it on its own: virtual modules have no directory, and Vite 7 and older resolve
 * their relative imports against the working directory. Other imports are unchanged.
 */
export function resolveExposeImport(importPath: string, root: string | undefined): string {
  if (!root || !importPath.startsWith('.')) return importPath;
  return normalizePathForImport(nodePath.resolve(root, importPath));
}

export const EXTERNAL_URL_RE = /^(?:[a-z]+:|\/\/)/i;

export function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

export function isAbsoluteUrl(src: string): boolean {
  if (/^[a-z]:[\\/]/i.test(src)) return false;
  return EXTERNAL_URL_RE.test(src);
}

// Matches literal `[hash]` / `[hash:N]` placeholders together with the separator
// that usually precedes them, so `remoteEntry-[hash].js` collapses to
// `remoteEntry.js` rather than `remoteEntry-.js`.
// Only ever used with String.prototype.replace, which resets lastIndex.
const HASH_PLACEHOLDER_RE = /(?:[._-]?\[hash(?::\d+)?\])/g;

export function hasFileExtension(fileName: string): boolean {
  const baseName = fileName.slice(
    Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1
  );
  const extensionIndex = baseName.lastIndexOf('.');

  return extensionIndex > 0;
}

/**
 * Resolve a bundler `filename` template that still contains `[hash]` placeholders
 * into the concrete, stable file name Module Federation serves.
 *
 * The federation entries are emitted by us rather than hashed by the bundler, so
 * the placeholder is dropped instead of being substituted. When stripping it also
 * removes the extension (`mf-[hash:8]` → `mf`), `.js` is appended so the result
 * stays a loadable module. The extension check deliberately looks at the basename
 * only — a dotted directory (`assets/v1.2/entry`) must not be mistaken for one.
 */
export function resolveHashPlaceholderFileName(fileName: string): string {
  if (!fileName.includes('[hash')) return fileName;

  const normalized = fileName.replace(HASH_PLACEHOLDER_RE, '');
  return hasFileExtension(normalized) ? normalized : `${normalized}.js`;
}

export const VITE_ID_PREFIX = '/@id/';
export const VITE_NULL_BYTE_PLACEHOLDER = '__x00__';

export function decodeViteId(id: string): string {
  if (!id.startsWith(VITE_ID_PREFIX)) return id;
  const viteId = id.slice(VITE_ID_PREFIX.length);
  return viteId.startsWith(VITE_NULL_BYTE_PLACEHOLDER)
    ? `\0${viteId.slice(VITE_NULL_BYTE_PLACEHOLDER.length)}`
    : viteId;
}
