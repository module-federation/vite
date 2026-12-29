import * as path from 'node:path';
import { hasFileExtension, isHttpUrl, normalizePathForImport } from './buildPaths';
import type { NormalizedModuleFederationOptions } from './normalizeModuleFederationOptions';

const COMMON_SHARED_SUBPATHS = Object.assign(Object.create(null) as Record<string, string[]>, {
  react: ['react/jsx-runtime', 'react/jsx-dev-runtime', 'react/compiler-runtime'],
  // Browser-safe only. Do not auto-map react-dom/server* — that would pull SSR
  // entries into the client share set. SSR imports them as normal modules, or
  // users add an explicit shared key.
  'react-dom': ['react-dom/client', 'react-dom/profiling'],
  preact: ['preact/hooks'],
  'solid-js': [
    'solid-js/web',
    'solid-js/store',
    'solid-js/html',
    'solid-js/h',
    'solid-js/jsx-runtime',
    'solid-js/jsx-dev-runtime',
  ],
  // First-party entry points only. zustand/context is not a v5 export.
  zustand: ['zustand/vanilla', 'zustand/react', 'zustand/middleware', 'zustand/shallow'],
});

const VITE_DEFAULT_ASSET_TYPES = [
  'apng',
  'bmp',
  'png',
  'jpe?g',
  'jfif',
  'pjpeg',
  'pjp',
  'gif',
  'svg',
  'ico',
  'webp',
  'avif',
  'cur',
  'jxl',
  'mp4',
  'webm',
  'ogg',
  'mp3',
  'wav',
  'flac',
  'aac',
  'opus',
  'mov',
  'm4a',
  'vtt',
  'woff2?',
  'eot',
  'ttf',
  'otf',
  'webmanifest',
  'pdf',
  'txt',
];

const CSS_ASSET_TYPES = ['css', 'scss', 'sass', 'less', 'styl', 'stylus'];

const ASSET_LIKE_IMPORT_RE = new RegExp(
  `\\.(${[...CSS_ASSET_TYPES, ...VITE_DEFAULT_ASSET_TYPES].join('|')})(?:[?#].*)?$`,
  'i'
);

export function isAssetLikeImport(source: string): boolean {
  return ASSET_LIKE_IMPORT_RE.test(source);
}

// Mirrors Vite's own OPTIMIZABLE_ENTRY_RE: its dependency optimizer only
// bundles .js/.cjs/.mjs/.ts/.cts/.mts entries — notably not .jsx/.tsx.
const VITE_OPTIMIZABLE_ENTRY_RE = /\.[cm]?[jt]s$/;

export function isViteOptimizableEntry(resolvedPath: string): boolean {
  return VITE_OPTIMIZABLE_ENTRY_RE.test(resolvedPath);
}

export function removeTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

export function ensureTrailingSlash(value: string): string {
  return `${removeTrailingSlash(value)}/`;
}

export function getBasePath(base?: string): string {
  return removeTrailingSlash(base || '/');
}

/** The path part of Vite's `base`, which may also be a full URL. */
export function getBasePathname(base?: string): string {
  if (!base) return '/';
  if (!isHttpUrl(base)) return base;
  try {
    return new URL(base).pathname;
  } catch {
    return '/';
  }
}

export function isNuxtClientBase(base?: string): boolean {
  return getBasePath(base).endsWith('/_nuxt');
}

export const VITE_FS_PREFIX = '/@fs/';

export function stripQueryAndHash(id: string): string {
  const queryIndex = id.indexOf('?');
  const hashIndex = id.indexOf('#');
  const endIndex =
    queryIndex === -1 ? hashIndex : hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex);
  return endIndex === -1 ? id : id.slice(0, endIndex);
}

/**
 * Whether a dev request asks for exactly `fileName`, ignoring query and hash.
 * A prefix match would also catch siblings such as `drums.json` for `drums.js`.
 * Names without an extension also answer to `.js`.
 */
export function isDevFileRequest(
  url: string | undefined,
  base: string,
  fileName: string
): url is string {
  if (!url) return false;
  const requested = stripQueryAndHash(url);
  const expected = (base + fileName).replace(/^\/?/, '/');
  return requested === expected || (!hasFileExtension(fileName) && requested === `${expected}.js`);
}

export function stripViteFsPrefix(id: string): string {
  if (!id.startsWith(VITE_FS_PREFIX)) return id;
  const file = id.slice(VITE_FS_PREFIX.length);
  // Vite file URLs can contain either a POSIX path or a Windows drive path.
  return file.startsWith('/') || /^[a-z]:\//i.test(file) ? file : `/${file}`;
}

export function normalizeNodeModulePath(source: string): string {
  return stripQueryAndHash(source).replace(/\\/g, '/');
}

export function getNodeModulesSuffix(source: string): string | undefined {
  const normalized = normalizeNodeModulePath(source);
  const marker = '/node_modules/';
  const index = normalized.lastIndexOf(marker);
  return index === -1 ? undefined : normalized.slice(index + marker.length);
}

export function isNodeModulePath(source: string): boolean {
  return source.includes('/node_modules/') || source.includes('\\node_modules\\');
}

export function filterId(id: unknown): id is string {
  return typeof id === 'string' && !id.includes('\0');
}

export function getCommonSharedSubpaths(sharedKey: string): string[] {
  return COMMON_SHARED_SUBPATHS[removeTrailingSlash(sharedKey)] || [];
}

/**
 * Resolves the public path for remote entries
 * @param options - Module Federation options
 * @param viteBase - Vite's base config value
 * @param originalBase - Original base config before any transformations
 * @returns The resolved public path
 */
export function resolvePublicPath(
  options: NormalizedModuleFederationOptions,
  viteBase: string,
  originalBase?: string
): string {
  // Use explicitly set publicPath if provided, but treat "auto" as unset
  // (webpack convention: "auto" means infer at runtime, not a literal path segment)
  if (options.publicPath && options.publicPath !== 'auto') {
    return options.publicPath;
  }

  // Use runtime inference when base was not explicitly configured.
  if (!originalBase) {
    return 'auto';
  }

  // Use viteBase if available, ensuring it ends with a slash
  if (viteBase) {
    // Embedded deployment using a relative base "./" should resolve to an
    // "auto" publicPath.
    if (viteBase === './') {
      return 'auto';
    }
    return ensureTrailingSlash(viteBase);
  }

  // Fallback to auto if no base is specified
  return 'auto';
}

/** Relative `./`-prefixed import specifier from `fromFile` to `targetFile`. */
export function toRelativeImport(fromFile: string, targetFile: string): string {
  const relative = normalizePathForImport(path.relative(path.dirname(fromFile), targetFile));
  return relative.startsWith('.') ? relative : `./${relative}`;
}
