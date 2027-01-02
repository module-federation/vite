import type { PreloadMap } from '../cssModuleHelpers';
import type { OutputAsset, OutputBundle, OutputChunk } from '../viteTypes';
import {
  addCssAssetsToAllExports,
  buildFileToShareKeyMap,
  collectCssAssets,
  createEmptyAssetMap,
  createExposeMatcher,
  deduplicateAssets,
  isCSSFile,
  processModuleAssets,
  trackAsset,
} from '../cssModuleHelpers';
import { normalizeModuleFederationOptions } from '../normalizeModuleFederationOptions';

function createRenderedModule() {
  return {
    code: '',
    originalLength: 0,
    removedExports: [],
    renderedExports: [],
    renderedLength: 0,
  };
}

function createAsset(fileName: string): OutputAsset {
  return {
    type: 'asset',
    fileName,
    name: fileName,
    names: [fileName],
    originalFileName: null,
    originalFileNames: [],
    source: '',
  };
}

function createChunk(fileName: string, overrides: Partial<OutputChunk> = {}): OutputChunk {
  return {
    type: 'chunk',
    fileName,
    name: fileName,
    code: '',
    map: null,
    preliminaryFileName: fileName,
    sourcemapFileName: null,
    facadeModuleId: null,
    isDynamicEntry: false,
    isEntry: false,
    moduleIds: [],
    exports: [],
    modules: {},
    dynamicImports: [],
    imports: [],
    ...overrides,
  };
}

describe('cssModuleHelpers', () => {
  describe('createEmptyAssetMap', () => {
    it('creates empty asset maps for js and css', () => {
      const result = createEmptyAssetMap();
      expect(result).toEqual({
        js: { sync: [], async: [] },
        css: { sync: [], async: [] },
      });
    });
  });

  describe('trackAsset', () => {
    let map: PreloadMap;

    beforeEach(() => {
      map = {};
    });

    it('tracks sync js asset', () => {
      trackAsset(map, 'module1', 'file.js', false, 'js');
      expect(map).toEqual({
        module1: {
          js: { sync: ['file.js'], async: [] },
          css: { sync: [], async: [] },
        },
      });
    });

    it('tracks async css asset', () => {
      trackAsset(map, 'module2', 'styles.css', true, 'css');
      expect(map).toEqual({
        module2: {
          js: { sync: [], async: [] },
          css: { sync: [], async: ['styles.css'] },
        },
      });
    });
  });

  describe('isCSSFile', () => {
    it.each([
      ['styles.css', true],
      ['styles.scss', true],
      ['styles.less', true],
      ['script.js', false],
      ['image.png', false],
      ['file.txt', false],
    ])('detects %s as CSS: %s', (filename, expected) => {
      expect(isCSSFile(filename)).toBe(expected);
    });
  });

  describe('collectCssAssets', () => {
    it('collects css assets from bundle', () => {
      const bundle = {
        'styles.css': createAsset('styles.css'),
        'script.js': createChunk('script.js'),
        'other.css': createAsset('other.css'),
      } satisfies OutputBundle;

      const result = collectCssAssets(bundle);
      expect(result).toEqual(new Set(['styles.css', 'other.css']));
    });

    it('skips css imported by url', () => {
      const bundle = {
        'styles.css': createAsset('styles.css'),
        'print.css': createAsset('print.css'),
        'script.js': createChunk('script.js', {
          viteMetadata: { importedAssets: new Set(['print.css']) },
        }),
      } satisfies OutputBundle;

      expect(collectCssAssets(bundle)).toEqual(new Set(['styles.css']));
    });

    it('ignores non-css assets', () => {
      const bundle = {
        'script.js': createChunk('script.js'),
        'image.png': createAsset('image.png'),
      } satisfies OutputBundle;

      const result = collectCssAssets(bundle);
      expect(result.size).toBe(0);
    });
  });

  describe('createExposeMatcher', () => {
    it('prefers an exact expose path over one that omits the extension', () => {
      const match = createExposeMatcher(['./src/App', './src/App.tsx', './src/Button'], '/root');

      expect(match('/root/src/App.tsx')).toBe('./src/App.tsx');
      expect(match('/root/src/App.jsx')).toBe('./src/App');
      expect(match('/root/src/Button.ts')).toBe('./src/Button');
      expect(match('/root/src/Button.css')).toBeUndefined();
    });
  });

  describe('processModuleAssets', () => {
    it('skips the bundle CSS fallback when metadata provides the styles', () => {
      const chunk = createChunk('entry.js', { modules: { 'style.css': createRenderedModule() } });
      const importedAssets = vi.fn();
      chunk.viteMetadata = { importedCss: new Set(['entry.css']), importedAssets: new Set() };
      Object.defineProperty(chunk.viteMetadata, 'importedAssets', { get: importedAssets });
      const map: PreloadMap = {};
      processModuleAssets({ 'entry.js': chunk }, map, (id) => id);
      expect(map['style.css'].css.sync).toEqual(['entry.css']);
      expect(importedAssets).not.toHaveBeenCalled();
    });

    it('processes module assets', () => {
      const bundle = {
        'chunk.js': {
          ...createChunk('chunk.js'),
          modules: {
            module1: createRenderedModule(),
            module2: createRenderedModule(),
          },
          dynamicImports: ['async.js'],
        },
        'async.js': createChunk('async.js'),
        'facade.js': { ...createChunk('facade.js'), facadeModuleId: 'module2' },
      } satisfies OutputBundle;

      const filesMap = {};
      const moduleMatcher = (path: string) => path;

      processModuleAssets(bundle, filesMap, moduleMatcher);

      expect(filesMap).toEqual({
        module1: {
          js: { sync: ['chunk.js'], async: ['async.js'] },
          css: { sync: [], async: [] },
        },
        module2: {
          js: { sync: ['chunk.js', 'facade.js'], async: ['async.js'] },
          css: { sync: [], async: [] },
        },
      });
    });

    it('tracks dynamic imports reachable through the static-import graph', () => {
      const bundle = {
        'entry.js': {
          ...createChunk('entry.js'),
          modules: {
            module1: createRenderedModule(),
          },
          imports: ['sibling.js'],
        },
        'sibling.js': {
          ...createChunk('sibling.js'),
          imports: ['nested.js'],
          dynamicImports: ['async.js'],
        },
        'nested.js': {
          ...createChunk('nested.js'),
          imports: ['entry.js'],
          dynamicImports: ['nested-async.js'],
        },
        'async.js': createChunk('async.js'),
        'nested-async.js': createChunk('nested-async.js'),
      } satisfies OutputBundle;

      const filesMap = {};
      const moduleMatcher = (path: string) => path;

      processModuleAssets(bundle, filesMap, moduleMatcher);

      expect(filesMap).toEqual({
        module1: {
          js: { sync: ['entry.js'], async: ['async.js', 'nested-async.js'] },
          css: { sync: [], async: [] },
        },
      });
    });

    it('tracks dynamic imports nested behind other dynamic imports', () => {
      const bundle = {
        'entry.js': {
          ...createChunk('entry.js'),
          modules: { module1: createRenderedModule() },
          dynamicImports: ['route-a.js'],
        },
        'route-a.js': {
          ...createChunk('route-a.js'),
          dynamicImports: ['route-b.js'],
        },
        'route-b.js': {
          ...createChunk('route-b.js'),
          imports: ['route-b-dependency.js'],
          dynamicImports: ['route-c.js', 'entry.js'],
        },
        'route-b-dependency.js': {
          ...createChunk('route-b-dependency.js'),
          dynamicImports: ['route-c.js'],
        },
        'route-c.js': createChunk('route-c.js'),
      } satisfies OutputBundle;

      const filesMap = {};
      processModuleAssets(bundle, filesMap, (modulePath) => modulePath);

      expect(filesMap).toEqual({
        module1: {
          js: {
            sync: ['entry.js'],
            async: ['route-a.js', 'route-b.js', 'route-c.js', 'entry.js'],
          },
          css: { sync: [], async: [] },
        },
      });
    });

    it('reuses chunk-graph analysis for multiple matched modules in one chunk', () => {
      const readDynamicImports = vi.fn(() => ['async.js', 'async.css']);
      const sharedChunk = createChunk('shared.js', {
        imports: ['nested.js'],
      });
      Object.defineProperty(sharedChunk, 'dynamicImports', {
        configurable: true,
        enumerable: true,
        get: readDynamicImports,
      });

      const bundle = {
        'entry.js': {
          ...createChunk('entry.js'),
          modules: {
            module1: createRenderedModule(),
            module2: createRenderedModule(),
          },
          imports: ['shared.js'],
          viteMetadata: {
            importedCss: new Set(['entry.css']),
          },
        },
        'shared.js': sharedChunk,
        'nested.js': {
          ...createChunk('nested.js'),
          imports: ['entry.js'],
          dynamicImports: ['nested-async.js'],
        },
        'async.js': createChunk('async.js'),
        'async.css': createAsset('async.css'),
        'nested-async.js': createChunk('nested-async.js'),
        'entry.css': createAsset('entry.css'),
      } satisfies OutputBundle;

      const filesMap = {};
      processModuleAssets(bundle, filesMap, (modulePath) => modulePath);

      expect(filesMap).toEqual({
        module1: {
          js: { sync: ['entry.js'], async: ['async.js', 'nested-async.js'] },
          css: { sync: ['entry.css'], async: ['async.css'] },
        },
        module2: {
          js: { sync: ['entry.js'], async: ['async.js', 'nested-async.js'] },
          css: { sync: ['entry.css'], async: ['async.css'] },
        },
      });
      expect(readDynamicImports).toHaveBeenCalledTimes(1);
    });

    it('tracks CSS assets from viteMetadata.importedCss', () => {
      const bundle = {
        'App-abc123.js': {
          ...createChunk('App-abc123.js'),
          modules: {
            '/src/App.tsx': createRenderedModule(),
            '/src/App.css.ts': createRenderedModule(),
            '/src/App.css.ts.vanilla.css': createRenderedModule(),
          },
          dynamicImports: [],
          viteMetadata: {
            importedCss: new Set<string>(['app.css']),
            importedAssets: new Set<string>(),
          },
        },
        'app.css': createAsset('app.css'),
      } satisfies OutputBundle;

      const filesMap = {};
      const moduleMatcher = (path: string) => (path === '/src/App.tsx' ? path : undefined);

      processModuleAssets(bundle, filesMap, moduleMatcher);

      expect(filesMap).toEqual({
        '/src/App.tsx': {
          js: { sync: ['App-abc123.js'], async: [] },
          css: { sync: ['app.css'], async: [] },
        },
      });
    });

    it('tracks CSS assets when chunk contains CSS modules but viteMetadata.importedCss is empty', () => {
      const bundle = {
        'App-abc123.js': {
          ...createChunk('App-abc123.js'),
          modules: {
            '/src/App.tsx': createRenderedModule(),
            '/src/App.css.ts': createRenderedModule(),
            '/src/App.css.ts.vanilla.css': createRenderedModule(),
          },
          dynamicImports: [],
          viteMetadata: {
            importedCss: new Set<string>(),
            importedAssets: new Set<string>(),
          },
        },
        'app.css': createAsset('app.css'),
      } satisfies OutputBundle;

      const filesMap = {};
      const moduleMatcher = (path: string) => (path === '/src/App.tsx' ? path : undefined);

      processModuleAssets(bundle, filesMap, moduleMatcher);

      expect(filesMap).toEqual({
        '/src/App.tsx': {
          js: { sync: ['App-abc123.js'], async: [] },
          css: { sync: ['app.css'], async: [] },
        },
      });
    });
  });

  describe('addCssAssetsToAllExports', () => {
    it('adds css assets to all exports', () => {
      const filesMap = {
        module1: createEmptyAssetMap(),
        module2: createEmptyAssetMap(),
      };
      const cssAssets = new Set(['styles.css']);

      addCssAssetsToAllExports(filesMap, cssAssets);

      expect(filesMap.module1.css.sync).toEqual(['styles.css']);
      expect(filesMap.module2.css.sync).toEqual(['styles.css']);
    });
  });

  describe('deduplicateAssets', () => {
    it('deduplicates assets', () => {
      const filesMap = {
        module1: {
          js: { sync: ['file.js', 'file.js'], async: [] },
          css: { sync: ['styles.css', 'styles.css'], async: [] },
        },
      };

      const result = deduplicateAssets(filesMap);
      expect(result.module1.js.sync).toEqual(['file.js']);
      expect(result.module1.css.sync).toEqual(['styles.css']);
    });
  });

  describe('buildFileToShareKeyMap', () => {
    it('builds file to share key map', async () => {
      const shareKeys = new Set(['react']);
      const resolveFn = vi.fn().mockResolvedValue({ id: 'path/to/react.js' });

      // Mock normalizeModuleFederationOptions
      vi.mock('../normalizeModuleFederationOptions', () => ({
        normalizeModuleFederationOptions: vi.fn((options) => ({
          name: 'test-app',
          virtualModuleDir: '__mf_virtual_test',
          bundleAllCSS: options.bundleAllCSS || false,
        })),
      }));

      const result = await buildFileToShareKeyMap(
        shareKeys,
        resolveFn,
        normalizeModuleFederationOptions({ name: 'test-app' })
      );
      expect(result.get('path/to/react.js')).toBe('react');
    });
  });

  describe('bundleAllCSS option', () => {
    it('should default bundleAllCSS to false when not specified', () => {
      const options = normalizeModuleFederationOptions({
        name: 'test-app',
        exposes: {
          './Button': './src/Button.jsx',
        },
      });

      expect(options.bundleAllCSS).toBe(false);
    });

    it('should set bundleAllCSS to false when explicitly set to false', () => {
      const options = normalizeModuleFederationOptions({
        name: 'test-app',
        exposes: {
          './Button': './src/Button.jsx',
        },
        bundleAllCSS: false,
      });

      expect(options.bundleAllCSS).toBe(false);
    });

    it('should set bundleAllCSS to true when explicitly set to true', () => {
      const options = normalizeModuleFederationOptions({
        name: 'test-app',
        exposes: {
          './Button': './src/Button.jsx',
        },
        bundleAllCSS: true,
      });

      expect(options.bundleAllCSS).toBe(true);
    });
  });
});
