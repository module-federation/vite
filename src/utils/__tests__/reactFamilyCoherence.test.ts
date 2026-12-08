import { beforeEach, vi } from 'vitest';
import { federation } from '../../index';
import {
  type ModuleFederationOptions,
  normalizeModuleFederationOptions,
} from '../normalizeModuleFederationOptions';
import { warnIfReactFamilySharesDiffer } from '../reactFamilyCoherence';

const { mfWarnSpy } = vi.hoisted(() => ({ mfWarnSpy: vi.fn() }));

vi.mock('../logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger')>();
  return { ...actual, mfWarn: (...args: unknown[]) => mfWarnSpy(...args) };
});

type Shared = NonNullable<ModuleFederationOptions['shared']>;

const check = (shared: Shared) =>
  warnIfReactFamilySharesDiffer(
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

  it('accepts a coherent config and string entries', () => {
    check(coherent);
    check(['react', 'react-dom']);
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('does not require missing siblings or subpaths to be shared', () => {
    check({ react: { singleton: true, import: false } });
    check({ 'react-dom': { singleton: true } });
    check({
      react: { singleton: true, import: false },
      'react-dom': { singleton: true, import: false },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('does not compare strictVersion, version or requiredVersion', () => {
    check({
      react: { ...coherent.react, strictVersion: true, requiredVersion: '^19.0.0' },
      'react-dom': { ...coherent['react-dom'], version: '18.3.1', requiredVersion: '^18.0.0' },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('warns once, naming only mismatches in singleton, shareScope and import', () => {
    expect(() =>
      check({
        react: { ...coherent.react, strictVersion: true },
        'react-dom': { version: '19.2.8', shareScope: 'ui', import: false },
      })
    ).not.toThrow();
    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
    expect(warnedMessage()).toContain('singleton differs: react=true, react-dom=false.');
    expect(warnedMessage()).toContain('shareScope differs: react=default, react-dom=ui.');
    expect(warnedMessage()).toContain('import differs: react=local, react-dom=false.');
    expect(warnedMessage()).not.toContain('version differs');
    expect(warnedMessage()).not.toContain('Not shared');
  });

  it('includes explicitly shared subpaths and aliases by request', () => {
    check({
      ...coherent,
      'react/jsx-runtime': { version: '19.2.4' },
      reactNamespace: { import: 'react', request: 'react/', shareKey: 'react/' },
    });
    expect(warnedMessage()).toContain(
      'singleton differs: react=true, react-dom=true, react/jsx-runtime=false, reactNamespace=false.'
    );
  });

  it('does not confuse replacement imports with the React family', () => {
    check({
      ...coherent,
      react: { import: 'preact', request: 'preact', shareKey: 'preact' },
      'react-dom/server': { import: false },
      'react-dom/profiling': { shareScope: 'ui' },
    });
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('does not check shares in hostProvidesAllShared mode', () => {
    const plugins = federation({
      name: 'test-module',
      shared: coherent,
      experiments: { hostProvidesAllShared: true },
    });
    expect(
      plugins.find((plugin) => plugin?.name === 'vite:module-federation-config')
    ).toBeUndefined();
  });
});
