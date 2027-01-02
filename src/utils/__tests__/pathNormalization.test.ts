import { describe, expect, it } from 'vitest';
import {
  ensureTrailingSlash,
  getBasePath,
  getBasePathname,
  getCommonSharedSubpaths,
  isAssetLikeImport,
  isNuxtClientBase,
  isNodeModulePath,
  normalizeNodeModulePath,
  removeTrailingSlash,
  resolvePublicPath,
} from '../pathNormalization';
import type { NormalizedModuleFederationOptions } from '../normalizeModuleFederationOptions';

const mfPublicPathOption = (publicPath?: string) =>
  ({ publicPath }) as unknown as NormalizedModuleFederationOptions;

describe('pathNormalization', () => {
  it('removes one trailing slash', () => {
    expect(removeTrailingSlash('/vite/')).toBe('/vite');
    expect(removeTrailingSlash('/vite')).toBe('/vite');
  });

  it('ensures one trailing slash', () => {
    expect(ensureTrailingSlash('/vite')).toBe('/vite/');
    expect(ensureTrailingSlash('/vite/')).toBe('/vite/');
  });

  it('normalizes Vite base paths', () => {
    expect(getBasePath('/_nuxt/')).toBe('/_nuxt');
    expect(getBasePath(undefined)).toBe('');
  });

  it('reads the path part of a Vite base that may be a URL', () => {
    expect(getBasePathname(undefined)).toBe('/');
    expect(getBasePathname('')).toBe('/');
    expect(getBasePathname('/app/')).toBe('/app/');
    expect(getBasePathname('https://cdn.example.com/app/')).toBe('/app/');
    expect(getBasePathname('https://cdn.example.com')).toBe('/');
    expect(getBasePathname('http://')).toBe('/');
  });

  it('detects Nuxt client base paths', () => {
    expect(isNuxtClientBase('/_nuxt/')).toBe(true);
    expect(isNuxtClientBase('/app/_nuxt/')).toBe(true);
    expect(isNuxtClientBase('/assets/')).toBe(false);
  });

  it('normalizes node_modules paths', () => {
    expect(normalizeNodeModulePath('C:\\repo\\node_modules\\react\\index.js?v=1')).toBe(
      'C:/repo/node_modules/react/index.js'
    );
    expect(isNodeModulePath('/repo/node_modules/react/index.js')).toBe(true);
    expect(isNodeModulePath('C:\\repo\\node_modules\\react\\index.js')).toBe(true);
    expect(isNodeModulePath('/repo/src/App.tsx')).toBe(false);
  });

  it('removes queries without regex backtracking', () => {
    expect(normalizeNodeModulePath(`/repo/file.js?${'?'.repeat(10_000)}\n`)).toBe('/repo/file.js');
  });

  it('lists only browser-safe react-dom common subpaths', () => {
    expect(getCommonSharedSubpaths('react-dom')).toEqual([
      'react-dom/client',
      'react-dom/profiling',
    ]);
    expect(getCommonSharedSubpaths('react-dom')).not.toContain('react-dom/server');
    expect(getCommonSharedSubpaths('react-dom')).not.toContain('react-dom/server.browser');
  });

  it('lists solid-js jsx runtimes and zustand middleware/shallow as common subpaths', () => {
    expect(getCommonSharedSubpaths('solid-js')).toEqual([
      'solid-js/web',
      'solid-js/store',
      'solid-js/html',
      'solid-js/h',
      'solid-js/jsx-runtime',
      'solid-js/jsx-dev-runtime',
    ]);
    expect(getCommonSharedSubpaths('zustand')).toEqual([
      'zustand/vanilla',
      'zustand/react',
      'zustand/middleware',
      'zustand/shallow',
    ]);
    expect(getCommonSharedSubpaths('zustand')).not.toContain('zustand/context');
  });

  it.each([
    'styles.css',
    'styles.scss?inline',
    'icon.svg#sprite',
    'sound.mp3',
    'manifest.webmanifest?url',
    'document.pdf?raw',
    'image.jxl',
    'movie.mov',
  ])('detects asset-like imports (%s)', (source) => {
    expect(isAssetLikeImport(source)).toBe(true);
  });

  it('does not treat JavaScript module imports as asset-like', () => {
    expect(isAssetLikeImport('@ui-lib/button')).toBe(false);
    expect(isAssetLikeImport('react/jsx-runtime')).toBe(false);
  });
});

describe('resolvePublicPath', () => {
  it('returns an explicitly configured publicPath verbatim', () => {
    expect(
      resolvePublicPath(mfPublicPathOption('https://cdn.example.com/'), '/anything/', '/anything/')
    ).toBe('https://cdn.example.com/');
  });

  it('treats an explicit "auto" publicPath as unset and derives from base', () => {
    expect(resolvePublicPath(mfPublicPathOption('auto'), '/base/', '/base/')).toBe('/base/');
  });

  it('uses an absolute base as the publicPath, normalized with a trailing slash', () => {
    expect(resolvePublicPath(mfPublicPathOption(), '/base/', '/base/')).toBe('/base/');
    expect(resolvePublicPath(mfPublicPathOption(), '/base', '/base')).toBe('/base/');
  });

  it('infers publicPath at runtime to be "auto" for a relative base "./"', () => {
    expect(resolvePublicPath(mfPublicPathOption(), './', './')).toBe('auto');
    expect(resolvePublicPath(mfPublicPathOption(), '/', './')).toBe('auto');
  });
});
