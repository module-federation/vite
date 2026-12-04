import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, vi } from 'vitest';
import { federation } from '../../index';
import {
  ModuleFederationOptions,
  normalizeModuleFederationOptions,
} from '../normalizeModuleFederationOptions';
import { assertReactFamilyCoherence } from '../reactFamilyCoherence';

const { mfWarnSpy } = vi.hoisted(() => ({ mfWarnSpy: vi.fn() }));

vi.mock('../logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger')>();
  return { ...actual, mfWarn: (...args: unknown[]) => mfWarnSpy(...args) };
});

type Shared = NonNullable<ModuleFederationOptions['shared']>;

const normalize = (shared: Shared) =>
  assertReactFamilyCoherence(
    normalizeModuleFederationOptions({ name: 'test-module', shared }).shared
  );

const coherent = {
  react: { singleton: true, version: '19.2.4' },
  'react-dom': { singleton: true, version: '19.2.4' },
} satisfies Shared;

const warnedMessage = () => String(mfWarnSpy.mock.calls[0]?.[0]);

describe('React family coherence', () => {
  beforeEach(() => {
    mfWarnSpy.mockClear();
  });

  it('accepts a coherent config', () => {
    normalize(coherent);
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('accepts a coherent config with explicit subpath keys', () => {
    const entry = { singleton: true, version: '19.2.4' };
    normalize({
      react: entry,
      'react/jsx-runtime': entry,
      'react/jsx-dev-runtime': entry,
      'react/compiler-runtime': entry,
      'react-dom': entry,
      'react-dom/client': entry,
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('does not touch a config without React', () => {
    normalize({
      lodash: { version: '4.17.21' },
      vue: { singleton: true, version: '3.5.0' },
      'react-dom/server': { version: '19.2.4' },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('warns when react-dom is shared and react is not', () => {
    normalize({ 'react-dom': coherent['react-dom'] });
    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
    expect(warnedMessage()).toContain(
      'Not shared: react, react/jsx-runtime, react/jsx-dev-runtime, react/compiler-runtime.'
    );
  });

  it('warns when react is shared and react-dom is not', () => {
    normalize({ react: coherent.react });
    expect(warnedMessage()).toContain('Not shared: react-dom, react-dom/client.');
  });

  it('warns when react is consume-only and its subpaths have no key', () => {
    normalize({ react: { ...coherent.react, import: false }, 'react-dom': coherent['react-dom'] });
    expect(warnedMessage()).toContain('react/jsx-runtime');
    expect(warnedMessage()).toContain('import differs: react=false, react-dom=local.');
  });

  it('warns when some subpaths are shared and others are not', () => {
    normalize({
      react: { ...coherent.react, import: false },
      'react/jsx-runtime': { ...coherent.react, import: false },
      'react-dom': { ...coherent['react-dom'], import: false },
    });
    expect(warnedMessage()).toContain(
      'Not shared: react/jsx-dev-runtime, react/compiler-runtime, react-dom/client.'
    );
  });

  it('warns when only some members are singletons', () => {
    normalize({ react: coherent.react, 'react-dom': { version: '19.2.4' } });
    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
    expect(warnedMessage()).toContain('singleton differs: react=true, react-dom=false.');
  });

  it('names an explicit subpath key that is not a singleton', () => {
    normalize({ ...coherent, 'react/jsx-runtime': { version: '19.2.4' } });
    expect(warnedMessage()).toContain(
      'singleton differs: react=true, react-dom=true, react/jsx-runtime=false.'
    );
  });

  it('throws on a singleton-only difference when the family uses strictVersion', () => {
    const strict = { strictVersion: true, version: '19.2.4' };
    expect(() => normalize({ react: { ...strict, singleton: true }, 'react-dom': strict })).toThrow(
      /singleton differs: react=true, react-dom=false\. react, react-dom.*strictVersion is set/
    );
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('accepts a family where no member is a singleton', () => {
    normalize({ react: { version: '19.2.4' }, 'react-dom': { version: '19.2.4' } });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('accepts string entries for react and react-dom', () => {
    normalize(['react', 'react-dom']);
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('warns when versions differ', () => {
    normalize({ react: coherent.react, 'react-dom': { singleton: true, version: '19.2.8' } });
    expect(warnedMessage()).toContain('version differs: react=19.2.4, react-dom=19.2.8.');
  });

  it('warns when shareScope differs', () => {
    normalize({
      react: coherent.react,
      'react-dom': { ...coherent['react-dom'], shareScope: 'ui' },
    });
    expect(warnedMessage()).toContain('shareScope differs: react=default, react-dom=ui.');
  });

  it('warns when import mode differs', () => {
    normalize({ react: coherent.react, 'react-dom': { ...coherent['react-dom'], import: false } });
    expect(warnedMessage()).toContain('import differs: react=local, react-dom=false.');
  });

  it('names an explicit subpath key that differs', () => {
    normalize({
      ...coherent,
      'react/jsx-runtime': { singleton: true, version: '19.2.8' },
    });
    expect(warnedMessage()).toContain(
      'version differs: react=19.2.4, react-dom=19.2.4, react/jsx-runtime=19.2.8.'
    );
  });

  it('does not compare requiredVersion ranges', () => {
    normalize({
      react: { ...coherent.react, requiredVersion: '^19.2.0' },
      'react-dom': { ...coherent['react-dom'], requiredVersion: '^18.0.0' },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('checks a prefix alias that requests react/', () => {
    normalize({
      ...coherent,
      reactNamespace: {
        import: 'react',
        request: 'react/',
        shareKey: 'react/',
        version: '19.2.4',
      },
    });
    expect(warnedMessage()).toContain(
      'singleton differs: react=true, react-dom=true, reactNamespace=false.'
    );
  });

  it('ignores a react key that requests another package', () => {
    normalize({
      react: { import: 'preact', request: 'preact', shareKey: 'preact', strictVersion: true },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('does not check members outside the required list', () => {
    normalize({ ...coherent, 'react-dom/profiling': { version: '18.0.0' } });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('throws when strictVersion differs, because one member uses it', () => {
    expect(() =>
      normalize({
        react: { ...coherent.react, strictVersion: true },
        'react-dom': coherent['react-dom'],
      })
    ).toThrow(/strictVersion differs: react=true, react-dom=false\..*strictVersion is set/);
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('throws on any problem when the whole family uses strictVersion', () => {
    const strict = { singleton: true, strictVersion: true };
    expect(() =>
      normalize({
        react: { ...strict, version: '19.2.4' },
        'react-dom': { ...strict, version: '19.2.8' },
      })
    ).toThrow(/version differs: react=19\.2\.4, react-dom=19\.2\.8\./);
  });

  it('names every offending field in one message', () => {
    normalize({
      react: coherent.react,
      'react-dom': { version: '19.2.8', shareScope: 'ui', import: false },
    });
    const message = warnedMessage();
    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
    for (const part of [
      'singleton differs',
      'version differs',
      'shareScope differs',
      'import differs',
    ]) {
      expect(message).toContain(part);
    }
  });

  describe('in the plugin', () => {
    const roots: string[] = [];
    afterAll(() => {
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    });

    function createRoot(versions: Record<string, string>) {
      const root = mkdtempSync(path.join(tmpdir(), 'mf-react-coherence-'));
      roots.push(root);
      for (const [name, version] of Object.entries(versions)) {
        const dir = path.join(root, 'node_modules', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
        writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};');
      }
      return root;
    }

    function resolveConfig(options: ModuleFederationOptions, root: string) {
      const plugin = federation(options).find((p) => p?.name === 'vite:module-federation-config');
      plugin.configResolved({ root, resolve: {}, ssr: {}, isProduction: false });
    }

    const options = (shared: Shared): ModuleFederationOptions => ({
      name: 'test-module',
      shared,
    });

    it('compares the versions installed in the Vite root', () => {
      const root = createRoot({ react: '19.2.4', 'react-dom': '18.3.1' });
      resolveConfig(
        options({ react: { singleton: true }, 'react-dom': { singleton: true } }),
        root
      );
      expect(warnedMessage()).toContain('version differs: react=19.2.4, react-dom=18.3.1.');
    });

    it('stays quiet when the Vite root has matching versions', () => {
      const root = createRoot({ react: '19.2.4', 'react-dom': '19.2.4' });
      resolveConfig(
        options({ react: { singleton: true }, 'react-dom': { singleton: true } }),
        root
      );
      expect(mfWarnSpy).not.toHaveBeenCalled();
    });

    it('throws from configResolved when the family uses strictVersion', () => {
      const root = createRoot({ react: '19.2.4', 'react-dom': '19.2.4' });
      expect(() =>
        resolveConfig(options({ react: { singleton: true, strictVersion: true } }), root)
      ).toThrow(/Not shared: react-dom, react-dom\/client\..*strictVersion is set/);
    });

    it('does not check shares in hostProvidesAllShared mode', () => {
      const plugins = federation({
        ...options({ react: { strictVersion: true } }),
        experiments: { hostProvidesAllShared: true },
      });
      expect(plugins.find((p) => p?.name === 'vite:module-federation-config')).toBeUndefined();
    });
  });
});
