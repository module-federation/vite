import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'url';
import { parseAst } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePathForImport } from '../../utils/buildPaths';
import {
  normalizeModuleFederationOptions,
  type NormalizedModuleFederationOptions,
  ShareItem,
} from '../../utils/normalizeModuleFederationOptions';
import { findPackageFrom, getInstalledPackageJson } from '../../utils/packageUtils';
import { getSharedExportConditions } from '../../utils/sharedExportConditions';
import { setTreeShakingBuildMode } from '../../utils/treeShaking';
import {
  addTreeShakingGraphQuery,
  getConcreteSharedImportSource,
  getLocalProviderImportPath,
  getProjectResolvedImportPath,
  getSharedNamedExports,
  getTreeShakingGraphToken,
  getTreeShakingSharedProviderImportId,
  hasTreeShakingSharedProvider,
  invalidateSharedExportInspectionCache,
  isCoalescableLoadShareWrapper,
  markLoadShareWrapperNotCoalescable,
  prependWorkspaceSingletonSsrImport,
  refreshTreeShakingModules,
  resetConcreteSharedImportSourceCache,
  setWorkspaceEntryConditions,
  stripTreeShakingGraphQuery,
  writeLoadShareModule,
  writePreBuildLibPath,
} from '../virtualShared_preBuild';

let currentOptions: NormalizedModuleFederationOptions;
const getNormalizeModuleFederationOptions = () => currentOptions;

const { writeSyncSpy, mfWarnSpy } = vi.hoisted(() => ({
  writeSyncSpy: vi.fn(),
  mfWarnSpy: vi.fn(),
}));

const { hasPackageDependencyMock, packageDetectionCwdMock, createRequireSpy } = vi.hoisted(() => ({
  hasPackageDependencyMock: vi.fn<(pkg: string) => boolean>(() => false),
  packageDetectionCwdMock: vi.fn(() => '/repo/apps/remote'),
  createRequireSpy: vi.fn(),
}));

const { sideEffectChannels, openLoopKeepingChannel } = vi.hoisted(() => ({
  sideEffectChannels: [] as MessageChannel[],
  openLoopKeepingChannel: () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {};
    return channel;
  },
}));

/** MessagePorts currently counted as keeping this process's event loop alive. */
function loopKeepingPortCount(): number {
  return process.getActiveResourcesInfo().filter((type) => type === 'MessagePort').length;
}

type MockRequire = NodeJS.Require & {
  resolve: NodeJS.RequireResolve;
};

function expectLiveSingletonProxy(generatedCode: string, pkg: string, namedExports: string[]) {
  const cacheDescriptor = JSON.stringify({
    canonical: `default:${pkg}`,
    aliases: [pkg],
  });
  const exportList = namedExports.map((name, index) => `__mf_${index} as ${name}`).join(', ');

  expect(generatedCode).toContain('let __mfDefaultExport;');
  namedExports.forEach((name, index) => {
    expect(generatedCode).toContain(`let __mf_${index};`);
    expect(generatedCode).toContain(`__mf_${index} = mod[${JSON.stringify(name)}];`);
  });
  expect(generatedCode).toContain('const __mfApplySharedExports = (mod) => {');
  expect(generatedCode).toContain('__mfDefaultExport = (() => {');
  expect(generatedCode).toContain(
    `__mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedExports);`
  );
  expect(generatedCode).toContain('__mfApplySharedExports(exportModule);');
  expect(generatedCode).toContain('export { __mfDefaultExport as default };');
  expect(generatedCode).toContain(`export { ${exportList} };`);
  expect(generatedCode).not.toMatch(/const \{[^}]+\} = exportModule;/);
}

// The mocked graph has one copy of each package, wherever it is looked up from.
vi.mocked(findPackageFrom).mockImplementation((name) => getInstalledPackageJson(name));

describe('tree-shaking graph ids', () => {
  it('adds, reads, replaces, and strips the graph token without losing other query data', () => {
    const tagged = addTreeShakingGraphQuery('/pkg/index.js?raw=true#fragment', '@scope/pkg');

    expect(tagged).toBe('/pkg/index.js?raw=true&__mf_tree_shaking_graph__=%40scope%2Fpkg#fragment');
    expect(getTreeShakingGraphToken(tagged)).toBe('@scope/pkg');
    expect(stripTreeShakingGraphQuery(tagged)).toBe('/pkg/index.js?raw=true#fragment');
    expect(addTreeShakingGraphQuery(tagged, 'replacement')).toBe(
      '/pkg/index.js?raw=true&__mf_tree_shaking_graph__=replacement#fragment'
    );
  });
});

vi.mock('../../utils/logger', () => ({
  mfWarn: mfWarnSpy,
}));

type PackageUtils = typeof import('../../utils/packageUtils');

vi.mock('../../utils/packageUtils', async (importOriginal) => ({
  localSourcePackages: new Set(),
  // The shared-cache key format must come from the real module; copies here drift from it.
  getSharedCacheDescriptor: (await importOriginal<PackageUtils>()).getSharedCacheDescriptor,
  sharedCacheHelperCode: (await importOriginal<PackageUtils>()).sharedCacheHelperCode,
  packageNameEncode: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_'),
  hasPackageDependency: hasPackageDependencyMock,
  getPackageDetectionCwd: packageDetectionCwdMock,
  getDependencyNames: (packageJson: Record<string, unknown> | undefined) =>
    packageJson
      ? Array.from(
          new Set(
            ['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) =>
              Object.keys((packageJson[field] as Record<string, string> | undefined) ?? {})
            )
          )
        )
      : [],
  resolveImportPath: vi.fn(() => '/repo/node_modules/@module-federation/runtime/dist/index.js'),
  // Resolution is stubbed by the `module` mock below.
  resolveModulePath: (specifier: string, from: string) =>
    createRequire(pathToFileURL(from)).resolve(specifier),
  getInstalledPackageEntry: vi.fn((pkg: string, opts?: { cwd?: string; conditions?: string[] }) => {
    if (pkg === 'react/jsx-runtime') {
      return '/repo/apps/remote/node_modules/react/jsx-runtime.js';
    }
    if (pkg === 'mock-package-star-dependency') {
      return '/repo/apps/remote/node_modules/mock-package-star-dependency/index.js';
    }
    if (pkg === 'mock-package-mutable-barrel') {
      return '/repo/apps/remote/node_modules/mock-package-mutable-barrel/index.js';
    }
    if (pkg === 'mock-package-mutable-source') {
      return '/repo/apps/remote/node_modules/mock-package-mutable-source/index.js';
    }
    if (pkg === 'mock-package-conditional-star-entry') {
      return '/repo/apps/remote/node_modules/mock-package-conditional-star-entry/index.js';
    }
    if (pkg === 'mock-package-cjs-star-entry') {
      return '/repo/apps/remote/node_modules/mock-package-cjs-star-entry/index.mjs';
    }
    if (pkg === 'mock-package-empty-cjs-star-entry') {
      return '/repo/apps/remote/node_modules/mock-package-empty-cjs-star-entry/index.mjs';
    }
    if (pkg === 'mock-package-nested-template-literal') {
      return '/repo/apps/remote/node_modules/mock-package-nested-template-literal/index.js';
    }
    if (pkg === 'mock-package-export-unicode-prefix') {
      return '/repo/apps/remote/node_modules/mock-package-export-unicode-prefix/index.js';
    }
    if (pkg === 'mock-package-export-unicode-suffix') {
      return '/repo/apps/remote/node_modules/mock-package-export-unicode-suffix/index.js';
    }
    if (pkg === 'mock-package-export-private-field') {
      return '/repo/apps/remote/node_modules/mock-package-export-private-field/index.js';
    }
    if (pkg === 'mock-package-export-in-identifiers') {
      return '/repo/apps/remote/node_modules/mock-package-export-in-identifiers/index.js';
    }
    if (pkg === 'mock-package-export-method-call') {
      return '/repo/apps/remote/node_modules/mock-package-export-method-call/index.js';
    }
    if (pkg === 'mock-package-export-member-assignment') {
      return '/repo/apps/remote/node_modules/mock-package-export-member-assignment/index.js';
    }
    if (pkg === 'mock-package-esm-only/stores' || pkg === 'mock-package-esm-only') {
      return '/repo/apps/remote/node_modules/mock-package-esm-only/dist/stores.js';
    }
    if (pkg === 'mock-package-subpath/feature') {
      return '/repo/apps/remote/node_modules/mock-package-subpath/dist/browser-feature.js';
    }
    if (pkg === 'lit') return '/repo/apps/remote/node_modules/lit/index.js';
    if (pkg === 'lit/directives/class-map.js') {
      return '/repo/apps/remote/node_modules/lit/directives/class-map.js';
    }
    if (pkg === 'mock-package-typeonly' || pkg.startsWith('mock-package-typeonly/')) {
      return '/repo/apps/remote/node_modules/mock-package-typeonly/src/index.jsx';
    }
    if (pkg === 'mock-package-runtime-type' || pkg.startsWith('mock-package-runtime-type/')) {
      return '/repo/apps/remote/node_modules/mock-package-runtime-type/src/index.js';
    }
    if (pkg === 'mock-package-reexport-type' || pkg.startsWith('mock-package-reexport-type/')) {
      return '/repo/apps/remote/node_modules/mock-package-reexport-type/src/index.js';
    }
    if (
      pkg === 'mock-package-generator-export' ||
      pkg.startsWith('mock-package-generator-export/')
    ) {
      return '/repo/apps/remote/node_modules/mock-package-generator-export/src/index.js';
    }
    if (
      pkg === 'mock-package-enum-destructure' ||
      pkg.startsWith('mock-package-enum-destructure/')
    ) {
      return '/repo/apps/remote/node_modules/mock-package-enum-destructure/src/index.js';
    }
    if (
      pkg === 'mock-package-browser-conditional' ||
      pkg.startsWith('mock-package-browser-conditional/')
    ) {
      if (opts?.conditions?.includes('node')) {
        return '/repo/apps/remote/node_modules/mock-package-browser-conditional/dist/server.js';
      }
      if (opts?.conditions?.includes('worker')) {
        return '/repo/apps/remote/node_modules/mock-package-browser-conditional/dist/worker.js';
      }
      return '/repo/apps/remote/node_modules/mock-package-browser-conditional/dist/browser.js';
    }
    if (pkg === 'mock-package-mode-conditional') {
      if (opts?.conditions?.includes('production')) {
        return '/repo/apps/remote/node_modules/mock-package-mode-conditional/dist/production.js';
      }
      if (opts?.conditions?.includes('development')) {
        return '/repo/apps/remote/node_modules/mock-package-mode-conditional/dist/development.js';
      }
      return '/repo/apps/remote/node_modules/mock-package-mode-conditional/dist/default.js';
    }
    if (pkg === 'mock-package-dual-shape') {
      return '/repo/apps/remote/node_modules/mock-package-dual-shape/dist/browser.js';
    }
    if (pkg === 'mock-package-cjs-comment') {
      return '/repo/apps/remote/node_modules/mock-package-cjs-comment/index.js';
    }
    if (pkg === 'mock-package-browser-esm-internal-cjs') {
      return '/repo/apps/remote/node_modules/mock-package-browser-esm-internal-cjs/index.js';
    }
    if (pkg === 'workspace-shared-lib') {
      return '/repo/packages/workspace-shared-lib/src/index.tsx';
    }
    if (pkg === 'workspace-unknown-exports') {
      return '/repo/packages/workspace-unknown-exports/src/index.ts';
    }
    if (pkg === 'workspace-esm-symlink') {
      return '/repo/apps/remote/node_modules/workspace-esm-symlink/src/index.ts';
    }
    if (pkg === 'workspace-cycle-a') {
      return '/repo/packages/workspace-cycle-a/src/index.ts';
    }
    if (pkg === 'workspace-cycle-b') {
      return '/repo/packages/workspace-cycle-b/src/index.ts';
    }
    if (pkg === 'workspace-producer' || pkg.startsWith('workspace-producer/')) {
      return '/repo/packages/workspace-producer/src/index.ts';
    }
    if (pkg === 'workspace-consumer') {
      return '/repo/packages/workspace-consumer/src/index.ts';
    }
    if (pkg === 'workspace-dual-format') {
      return '/repo/packages/workspace-dual-format/dist/index.js';
    }
    if (pkg === 'workspace-source-condition') {
      return opts?.conditions?.includes('my-source')
        ? '/repo/packages/workspace-source-condition/src/index.ts'
        : '/repo/packages/workspace-source-condition/dist/index.js';
    }
    if (pkg === 'workspace-parent-dual-format' && opts?.cwd === '/repo') {
      return '/repo/packages/workspace-parent-dual-format/dist/index.js';
    }
  }),
  findPackageFrom: vi.fn(),
  getInstalledPackageJson: vi.fn((pkg: string, opts?: { fromResolvedEntry?: string }) => {
    if (opts?.fromResolvedEntry) {
      opts = {
        ...opts,
        fromResolvedEntry: normalizePathForImport(opts.fromResolvedEntry),
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-shared-lib/')) {
      return {
        path: '/repo/packages/workspace-shared-lib/package.json',
        dir: '/repo/packages/workspace-shared-lib',
        packageJson: { name: 'workspace-shared-lib' },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-unknown-exports/')) {
      return {
        path: '/repo/packages/workspace-unknown-exports/package.json',
        dir: '/repo/packages/workspace-unknown-exports',
        packageJson: { name: 'workspace-unknown-exports' },
      };
    }
    if (
      opts?.fromResolvedEntry?.includes('/repo/apps/remote/node_modules/workspace-esm-symlink/')
    ) {
      return {
        path: '/repo/packages/workspace-esm-symlink/package.json',
        dir: '/repo/packages/workspace-esm-symlink',
        packageJson: { name: 'workspace-esm-symlink' },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-cycle-a/')) {
      return {
        path: '/repo/packages/workspace-cycle-a/package.json',
        dir: '/repo/packages/workspace-cycle-a',
        packageJson: {
          name: 'workspace-cycle-a',
          dependencies: { 'workspace-cycle-b': 'workspace:*' },
        },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-cycle-b/')) {
      return {
        path: '/repo/packages/workspace-cycle-b/package.json',
        dir: '/repo/packages/workspace-cycle-b',
        packageJson: {
          name: 'workspace-cycle-b',
          dependencies: { 'workspace-cycle-a': 'workspace:*' },
        },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-producer/')) {
      return {
        path: '/repo/packages/workspace-producer/package.json',
        dir: '/repo/packages/workspace-producer',
        packageJson: { name: 'workspace-producer' },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-consumer/')) {
      return {
        path: '/repo/packages/workspace-consumer/package.json',
        dir: '/repo/packages/workspace-consumer',
        packageJson: {
          name: 'workspace-consumer',
          dependencies: { 'workspace-producer': 'workspace:*' },
        },
      };
    }
    if (opts?.fromResolvedEntry?.includes('/repo/packages/workspace-dual-format/')) {
      return {
        path: '/repo/packages/workspace-dual-format/package.json',
        dir: '/repo/packages/workspace-dual-format',
        packageJson: {
          name: 'workspace-dual-format',
          exports: {
            '.': {
              import: { default: './dist/index.js' },
              require: { default: './dist/index.cjs' },
            },
          },
        },
      };
    }
    if (pkg === 'mock-package-browser-conditional') {
      return {
        path: '/repo/apps/remote/node_modules/mock-package-browser-conditional/package.json',
        dir: '/repo/apps/remote/node_modules/mock-package-browser-conditional',
        packageJson: {
          name: 'mock-package-browser-conditional',
          exports: {
            '.': {
              node: {
                import: './dist/server.js',
              },
              worker: {
                import: './dist/worker.js',
              },
              browser: {
                import: './dist/browser.js',
              },
              import: './dist/browser.js',
            },
          },
        },
      };
    }
    if (pkg === 'react-dom') {
      return {
        path: '/repo/apps/remote/node_modules/react-dom/package.json',
        dir: '/repo/apps/remote/node_modules/react-dom',
        packageJson: {
          name: 'react-dom',
          peerDependencies: {
            react: '^19.0.0',
          },
        },
      };
    }
    if (pkg === 'runtime-consumer') {
      return {
        path: '/repo/apps/remote/node_modules/runtime-consumer/package.json',
        dir: '/repo/apps/remote/node_modules/runtime-consumer',
        packageJson: {
          name: 'runtime-consumer',
          dependencies: {
            '@module-federation/enhanced': '^2.9.7',
            react: '^19.0.0',
          },
        },
      };
    }
    const entryDependencies: Record<string, Record<string, string>> = {
      'static-entry-consumer': { '@module-federation/runtime': '^2.9.7', vue: '^3.5.0' },
      'transitive-entry-consumer': { 'runtime-bridge': '1.0.0' },
      'runtime-bridge': { '@module-federation/runtime': '^2.9.7', vue: '^3.5.0' },
    };
    if (entryDependencies[pkg]) {
      return {
        path: `/repo/apps/remote/node_modules/${pkg}/package.json`,
        dir: `/repo/apps/remote/node_modules/${pkg}`,
        packageJson: { name: pkg, dependencies: entryDependencies[pkg] },
      };
    }
  }),
  getPackageName: (packageString: string) => {
    const match = packageString.match(/^(?:@[^/]+\/)?[^/]+/);
    return match ? match[0] : packageString;
  },
}));

// Mock VirtualModule to capture written code
vi.mock('../../utils/VirtualModule', () => {
  return {
    MF_OWNER_INFIX: '__mf_owner__',
    default: class MockVirtualModule {
      getPath = vi.fn(() => '/mock/path.js');
      getImportId = vi.fn(() => 'mock-import-id');
      writeSync = writeSyncSpy;
    },
  };
});

vi.mock('fs', () => ({
  existsSync: vi.fn((filePath: string) => {
    filePath = normalizePathForImport(filePath);
    return (
      filePath.endsWith('node_modules/lit/package.json') ||
      filePath.endsWith('/lit/package.json') ||
      filePath.endsWith('node_modules/lit/index.js') ||
      filePath.endsWith('/lit/index.js') ||
      filePath.endsWith('node_modules/lit/directives/class-map.js') ||
      filePath.endsWith('/lit/directives/class-map.js') ||
      filePath.endsWith('node_modules/mock-package-esm-only/package.json') ||
      filePath.endsWith('/mock-package-esm-only/package.json') ||
      filePath.endsWith('node_modules/mock-package-typeonly/package.json') ||
      filePath.endsWith('/mock-package-typeonly/package.json') ||
      filePath.endsWith('node_modules/mock-package-runtime-type/package.json') ||
      filePath.endsWith('/mock-package-runtime-type/package.json') ||
      filePath.endsWith('node_modules/mock-package-reexport-type/package.json') ||
      filePath.endsWith('/mock-package-reexport-type/package.json') ||
      filePath.endsWith('node_modules/mock-package-generator-export/package.json') ||
      filePath.endsWith('/mock-package-generator-export/package.json') ||
      filePath.endsWith('node_modules/mock-package-enum-destructure/package.json') ||
      filePath.endsWith('/mock-package-enum-destructure/package.json') ||
      filePath.endsWith('node_modules/mock-package-browser-conditional/package.json') ||
      filePath.endsWith('node_modules/mock-package-mutable-barrel/index.js') ||
      filePath.endsWith('node_modules/mock-package-mutable-source/index.js') ||
      filePath.endsWith('/mock-package-browser-conditional/package.json') ||
      filePath.endsWith('node_modules/mock-package-browser-conditional/dist/browser.js') ||
      filePath.endsWith('/mock-package-browser-conditional/dist/browser.js') ||
      filePath.endsWith('node_modules/mock-package-browser-conditional/dist/server.js') ||
      filePath.endsWith('/mock-package-browser-conditional/dist/server.js') ||
      filePath.endsWith('node_modules/mock-package-browser-conditional/dist/worker.js') ||
      filePath.endsWith('/mock-package-browser-conditional/dist/worker.js') ||
      filePath.endsWith('node_modules/mock-package-mode-conditional/dist/development.js') ||
      filePath.endsWith('/mock-package-mode-conditional/dist/development.js') ||
      filePath.endsWith('node_modules/mock-package-mode-conditional/dist/production.js') ||
      filePath.endsWith('/mock-package-mode-conditional/dist/production.js') ||
      filePath.endsWith('node_modules/mock-package-mode-conditional/dist/default.js') ||
      filePath.endsWith('/mock-package-mode-conditional/dist/default.js') ||
      filePath.endsWith('node_modules/mock-package-conditional-star-entry/index.js') ||
      filePath.endsWith('/mock-package-conditional-star-entry/index.js') ||
      filePath.endsWith('node_modules/mock-package-cjs-star-entry/index.mjs') ||
      filePath.endsWith('/mock-package-cjs-star-entry/index.mjs') ||
      filePath.endsWith('node_modules/mock-package-cjs-star-entry/index.cjs') ||
      filePath.endsWith('/mock-package-cjs-star-entry/index.cjs') ||
      filePath.endsWith('node_modules/mock-package-empty-cjs-star-entry/index.mjs') ||
      filePath.endsWith('/mock-package-empty-cjs-star-entry/index.mjs') ||
      filePath.endsWith('node_modules/mock-package-empty-cjs-star-entry/models.cjs') ||
      filePath.endsWith('/mock-package-empty-cjs-star-entry/models.cjs') ||
      filePath.endsWith('node_modules/mock-package-nested-template-literal/index.js') ||
      filePath.endsWith('/mock-package-nested-template-literal/index.js') ||
      filePath.endsWith('node_modules/mock-package-dual-shape/dist/browser.js') ||
      filePath.endsWith('/mock-package-dual-shape/dist/browser.js') ||
      filePath.endsWith('node_modules/mock-package-cjs-comment/index.js') ||
      filePath.endsWith('/mock-package-cjs-comment/index.js') ||
      filePath.endsWith('node_modules/mock-package-browser-esm-internal-cjs/index.js') ||
      filePath.endsWith('/mock-package-browser-esm-internal-cjs/index.js') ||
      filePath.endsWith('node_modules/react/jsx-runtime.js') ||
      filePath.endsWith('/repo/packages/workspace-shared-lib/package.json') ||
      filePath.endsWith('/repo/packages/workspace-unknown-exports/package.json') ||
      filePath.endsWith('/repo/packages/workspace-unknown-exports/src/index.ts') ||
      filePath.endsWith('/repo/packages/workspace-name-mismatch/package.json') ||
      filePath.endsWith('/repo/packages/workspace-cycle-a/package.json') ||
      filePath.endsWith('/repo/packages/workspace-cycle-b/package.json') ||
      filePath.endsWith('/repo/packages/workspace-producer/package.json') ||
      filePath.endsWith('/repo/packages/workspace-producer/src/index.ts') ||
      filePath.endsWith('/repo/packages/workspace-consumer/package.json') ||
      filePath.endsWith('/repo/packages/workspace-dual-format/package.json') ||
      filePath.endsWith('/repo/packages/workspace-dual-format/dist/index.js') ||
      filePath.endsWith('/repo/packages/mock-package-star-entry.js') ||
      filePath.endsWith('/repo/packages/default-only.js') ||
      filePath.endsWith('/repo/packages/default-only-type-exports.ts') ||
      filePath.endsWith('/repo/packages/default-only-export-lookalikes.js') ||
      filePath.endsWith('/repo/packages/minified-star-export.js') ||
      filePath.endsWith('/repo/packages/minified-namespace-export.js') ||
      filePath.endsWith('/repo/packages/comment-separated-star-export.js') ||
      filePath.endsWith('/repo/packages/default-only-cjs-lookalikes.js') ||
      filePath.endsWith('/repo/packages/typescript-cjs-barrel.js') ||
      filePath.endsWith('/repo/packages/babel-cjs-barrel.js') ||
      filePath.endsWith('/repo/packages/default-with-unknown-star.js') ||
      filePath.endsWith('/repo/packages/partial-with-unknown-star.js') ||
      filePath.endsWith('/repo/packages/barrel-with-cjs-star.js') ||
      filePath.endsWith('/repo/packages/hidden.cjs') ||
      filePath.endsWith('/repo/packages/generic-initializer.ts') ||
      filePath.endsWith('/repo/packages/multiline-headers.ts') ||
      filePath.endsWith('/repo/packages/semicolonless-statements.js') ||
      filePath.endsWith('/repo/packages/generic-and-multi.ts') ||
      filePath.endsWith('/repo/packages/relational-multi-declarator.ts') ||
      filePath.endsWith('/repo/packages/type-argument-followers.ts') ||
      filePath.endsWith('/repo/packages/multi-declarator.js') ||
      filePath.endsWith('/repo/packages/postfix-multi-declarator.js') ||
      filePath.endsWith('/repo/packages/default-regex.js') ||
      filePath.endsWith('/repo/packages/semicolonless-jsx.jsx') ||
      filePath.endsWith('/repo/packages/jsx-apostrophe.jsx') ||
      filePath.endsWith('/repo/packages/string-export-list.js') ||
      filePath.endsWith('/repo/packages/trailing-comma-export-list.js') ||
      filePath.endsWith('/repo/packages/default-reexport-list.js') ||
      filePath.endsWith('/repo/packages/string-namespace-export.js') ||
      filePath.endsWith('/repo/packages/nested-destructuring.js') ||
      filePath.endsWith('/repo/packages/nested-ts-exports.ts') ||
      filePath.endsWith('/repo/packages/nested-ts-export-alias.ts') ||
      filePath.endsWith('/repo/packages/nested-ts-export-enum.ts') ||
      filePath.endsWith('/repo/packages/export-as-name.js') ||
      filePath.endsWith('/repo/packages/defaulted-destructuring.js') ||
      filePath.endsWith('/repo/packages/typed-destructuring.ts') ||
      filePath.endsWith('/repo/packages/decorated-export.ts') ||
      filePath.endsWith('/repo/packages/export-import-alias.ts') ||
      filePath.endsWith('/repo/packages/export-property-key.ts') ||
      filePath.endsWith('/repo/packages/export-property-key-comments.ts') ||
      filePath.endsWith('/repo/packages/custom-shared-source/index.ts') ||
      filePath.endsWith('/repo/packages/nodenext-shared-source/index.ts') ||
      filePath.endsWith('/repo/packages/nodenext-shared-source/context.ts') ||
      filePath.endsWith('/repo/packages/cached-shared-source/index.ts') ||
      filePath.endsWith('/repo/packages/cached-shared-source/leaf.ts') ||
      filePath.endsWith('/repo/packages/esm-local-module-param.js') ||
      filePath.endsWith('/repo/packages/esm-local-exports-param.js') ||
      filePath.endsWith('/repo/packages/esm-plain-named-export.js') ||
      filePath.endsWith('/repo/packages/esm-rspack-bundle.js') ||
      filePath.endsWith('/repo/packages/cjs-module-exports.js') ||
      filePath.endsWith('/repo/packages/cjs-esm-keyword-lookalikes.js') ||
      filePath.endsWith('/repo/packages/cjs-class-field-keywords.js') ||
      filePath.endsWith('/repo/packages/cjs-dollar-export-binding.js')
    );
  }),
  readFileSync: vi.fn((filePath: string) => {
    filePath = normalizePathForImport(filePath);
    if (filePath.endsWith('/repo/packages/mock-package-star-entry.js')) {
      return `// docs: export * from './missing-comment';
const snippet = "export * from './missing-string'";
export * from 'mock-package-star-dependency'; export const directExport = 1;`;
    }
    if (filePath.endsWith('/repo/packages/default-only.js')) {
      return `// docs: export * from './missing-comment';
const snippet = "export const phantom = 1";
const pattern = /export\\s+\\*\\s+from/;
export default function createDefaultOnly() {}`;
    }
    if (filePath.endsWith('/repo/packages/default-only-type-exports.ts')) {
      return `export type { Phantom } from './types';
export interface Shape { value: string }
export declare const declaredOnly: string;
export default function createDefaultOnly() {}`;
    }
    if (filePath.endsWith('/repo/packages/export-property-key.ts')) {
      return `export const messages = {
  export: () => 'Export',
  'import': () => 'Import',
}
type Options = { export?: boolean; import ?: boolean }
export const visible = 2`;
    }
    if (filePath.endsWith('/repo/packages/export-property-key-comments.ts')) {
      return `export const messages = {
  export /* label */: () => 'Export',
}
type Options = { export /* label */ ? /* optional */ : boolean }
export const visible = 2`;
    }
    if (filePath.endsWith('/repo/packages/default-only-export-lookalikes.js')) {
      return `// export*from"./comment.js";
const minifiedSnippet = 'export*from"./string.js"';
const separatedSnippet = 'export/* comment */*from"./string.js"';
const markerPattern = /export\\*from/;
export default function createDefaultOnly() {}`;
    }
    if (filePath.endsWith('/repo/packages/minified-star-export.js')) {
      // Minifiers drop the whitespace around `*` and `from` (lit ships exactly this).
      return 'export*from"mock-package-star-dependency";export const directExport=1;';
    }
    if (filePath.endsWith('/repo/packages/minified-namespace-export.js')) {
      return 'export*as ns from"mock-package-star-dependency";export const directExport=1;';
    }
    if (filePath.endsWith('/repo/packages/comment-separated-star-export.js')) {
      return 'export/* first */*/* second */from/* third */"mock-package-star-dependency";';
    }
    if (filePath.endsWith('/repo/packages/default-only-cjs-lookalikes.js')) {
      return `// Object.defineProperty(exports, "__esModule", { value: true });
const typescriptSnippet = "__exportStar(require('./dependency'), exports)";
const babelSnippet = 'Object.defineProperty(exports, "named", descriptor)';
const assignmentSnippet = 'exports = module.exports';
const markerPattern = /exports\\s*(?:[,)]|=(?!=|>))/;
export default function createDefaultOnly() {}`;
    }
    if (filePath.endsWith('/repo/packages/typescript-cjs-barrel.js')) {
      return `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./dependency"), exports);`;
    }
    if (filePath.endsWith('/repo/packages/babel-cjs-barrel.js')) {
      return `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
var dependency = require("./dependency");
Object.keys(dependency).forEach(function (key) {
  if (key === "default" || key === "__esModule") return;
  Object.defineProperty(exports, key, {
    enumerable: true,
    get: function () { return dependency[key]; }
  });
});`;
    }
    if (filePath.endsWith('/repo/packages/default-with-unknown-star.js')) {
      return "export default {}; export * from 'unresolved-virtual-module';";
    }
    if (filePath.endsWith('/repo/packages/partial-with-unknown-star.js')) {
      return "export const visible = 1; export * from 'unresolved-virtual-module';";
    }
    if (filePath.endsWith('/repo/packages/barrel-with-cjs-star.js')) {
      return "export const visible = 1; export * from './hidden.cjs';";
    }
    if (filePath.endsWith('/repo/packages/hidden.cjs')) {
      return "module['exports'] = { hidden: 1 };";
    }
    if (filePath.endsWith('/repo/packages/generic-initializer.ts')) {
      return `export const definitionRefRegistry = new WeakMap<object, any>()
export const createThing = factory<Result, Options>()
export const nestedRegistry: Map<string, WeakMap<object, any>> = new Map();
export const identity = <T = string, U = number>(value: T) => value;
export const assertedRegistry = <Map<object, any>>new Map(), secondaryRegistry = new Map()
type Shape = Pick<Options, 'onClick'>
let registry: Map<string, number>
registry = new Map()
export function pick<
  T extends string,
  R = T,
>(value: T): R {
  return value as unknown as R
}`;
    }
    if (filePath.endsWith('/repo/packages/generic-and-multi.ts')) {
      return 'export const first = factory<Result, Options>(), second = 2;';
    }
    if (filePath.endsWith('/repo/packages/type-argument-followers.ts')) {
      return `export const Store = class Store<K, V> {}, first = 1;
export const Derived = class Derived<K, V> extends Store<K, V> {}, second = 2;
export const pick = flag ? <T, U>(value: T) => value : null, third = 3;
export const compared = left < right, fourth = value > { size: 1 }.size;
export const enabled = flag && <Map<Key, Value>>source;
export const fallback = source || <Map<Key, Value>>defaults;
export const selected = source ?? <Map<Key, Value>>defaults, last = 5;`;
    }
    if (filePath.endsWith('/repo/packages/relational-multi-declarator.ts')) {
      return 'export const first = left < right, second = value > (fallback);';
    }
    if (filePath.endsWith('/repo/packages/multi-declarator.js')) {
      return `export const first =
  /\\{;/,
  second = 2;`;
    }
    if (filePath.endsWith('/repo/packages/nested-ts-exports.ts')) {
      return `declare module 'virtual:config' {
  export const hidden: number
}

export namespace Shapes {
  export const inner = 1
}

export const value = 1`;
    }
    if (filePath.endsWith('/repo/packages/nested-ts-export-alias.ts')) {
      return [
        'export namespace Shapes {',
        '  namespace Internal { export const width = 1; }',
        '  export import Alias = Internal;',
        '}',
        'export const value = 2;',
      ].join('\n');
    }
    if (filePath.endsWith('/repo/packages/nested-ts-export-enum.ts')) {
      return 'enum Actions { export = 1 }; export const value = Actions.export;';
    }
    if (filePath.endsWith('/repo/packages/export-as-name.js')) {
      return `export const config = { export: true }
config.export
function helper() {}
export const reexport = true
const flag = reexport
class Local {}
const $export = 1
const μexport = 2
$export
function viaDollar() {}
μexport
function viaUnicode() {}`;
    }
    if (filePath.endsWith('/repo/packages/default-regex.js')) {
      return `export default /export const phantom = 1/
export const value = 1`;
    }
    if (filePath.endsWith('/repo/packages/postfix-multi-declarator.js')) {
      return 'export let first = count++ / total, second = /x/;';
    }
    if (filePath.endsWith('/repo/packages/jsx-apostrophe.jsx')) {
      return `export function Banner() {
  return <p>Don't miss it</p>
}

export const value = 1`;
    }
    if (filePath.endsWith('/repo/packages/semicolonless-jsx.jsx')) {
      return `export const a = 1, b = 2
export const withTheme = Component => props => <Component {...props} theme="light" />

export const Badge = () => (
  <span>
    ok
  </span>
)

export const Inline = <span>
  first line
  second line
</span>, later = 3`;
    }
    if (filePath.endsWith('/repo/packages/multiline-headers.ts')) {
      return `class Base {}
interface Store {}
export const Repo = class Repo
    extends Base
    implements Store {},
  repoName = 'repo';
export const Child = class
  Child extends
  Base implements
  Store {}, childName = 'child';
export const fn = function
  named() {}, fnName = 'named';
export const sym: unique
  symbol = Symbol(), symName = 'sym';
export const list: readonly
  string[] = [], listName = 'list';
export const isStore = (x: unknown): x
  is Store => true, guardName = 'guard';`;
    }
    if (filePath.endsWith('/repo/packages/semicolonless-statements.js')) {
      return `let x, y
export const a = 1
x = 2, y = 3
export const b = a
++x, y
export const total = a
  + b, other = 2
export const counter = x+++
  y, tail = 0
export const kind = obj.class
x = 2, y = 3
export const method = obj?.function
x = 2, y = 3`;
    }
    if (filePath.endsWith('/repo/packages/string-export-list.js')) {
      return 'const foo = 1; export { foo as "a-b", foo as valid };';
    }
    if (filePath.endsWith('/repo/packages/trailing-comma-export-list.js')) {
      // Prettier's default `trailingComma` formatting for a multi-line export list.
      return `export const first = 1;
export const second = 2;
export {
  first as alias,
};`;
    }
    if (filePath.endsWith('/repo/packages/default-reexport-list.js')) {
      // MUI's per-component barrel shape: a bare `export { default }` re-export
      // sitting next to real named exports.
      return `export { default } from './Button.mjs';
export { default as buttonClasses } from './buttonClasses.mjs';
export const buttonBase = 1;`;
    }
    if (filePath.endsWith('/repo/packages/string-namespace-export.js')) {
      return `export const visible = 1; export * as "a-b" from './dependency.js';`;
    }
    if (filePath.endsWith('/repo/packages/nested-destructuring.js')) {
      return 'export const visible = 1, { nested: { a, b } } = obj;';
    }
    if (filePath.endsWith('/repo/packages/defaulted-destructuring.js')) {
      return 'export const visible = 1; export const { a = fn(1, fake), b } = obj;';
    }
    if (filePath.endsWith('/repo/packages/typed-destructuring.ts')) {
      return 'export const visible = 1; export const { a, b }: Actions = obj;';
    }
    if (filePath.endsWith('/repo/packages/decorated-export.ts')) {
      return 'export const visible = 1; export @dec class Foo {}';
    }
    if (filePath.endsWith('/repo/packages/export-import-alias.ts')) {
      return 'export const visible = 1; export import Alias = Namespace;';
    }
    if (filePath.endsWith('node_modules/mock-package-star-dependency/index.js')) {
      return 'export const fromStar = 1; export function anotherFromStar() {}';
    }
    if (filePath.endsWith('node_modules/mock-package-mutable-barrel/index.js')) {
      return "export * from 'mock-package-mutable-source'; export const stable = 1;";
    }
    if (filePath.endsWith('node_modules/mock-package-mutable-source/index.js')) {
      return 'let/* binding */current = null; export function getCurrent() { return current; } export/* public */{ current as currentInstance };';
    }
    if (filePath.endsWith('node_modules/mock-package-conditional-star-entry/index.js')) {
      return "export * from 'mock-package-browser-conditional';";
    }
    if (filePath.endsWith('node_modules/mock-package-cjs-star-entry/index.mjs')) {
      return "export * from './index.cjs';";
    }
    if (filePath.endsWith('node_modules/mock-package-cjs-star-entry/index.cjs')) {
      return 'module.exports = { fromCommonJs: true };';
    }
    if (filePath.endsWith('node_modules/mock-package-empty-cjs-star-entry/index.mjs')) {
      return "export const visible = 1;\nexport * from './models.cjs';";
    }
    if (filePath.endsWith('node_modules/mock-package-empty-cjs-star-entry/models.cjs')) {
      // What TypeScript emits for a module that only re-exports types.
      return '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });';
    }
    if (filePath.endsWith('node_modules/mock-package-nested-template-literal/index.js')) {
      // Markup assembled from template literals nested inside the `${...}`
      // interpolations of an outer template literal. The `/` of the closing tag
      // is what makes a desynced scan observable: once a nested backtick is
      // mistaken for the outer closing backtick, the remaining template text is
      // scanned as code and that slash opens a regex which never closes.
      return [
        "const body = 'text';",
        'export const injectedHtml = `${`<div>`}${body}${`</div>`}`;',
        "const text = `${`'`}`;",
        'export const answer = text.length;',
        'export const guarded = `${(() => { if (true) /"/.test("x"); })()}`, afterGuard = 2;',
      ].join('\n');
    }
    if (filePath.endsWith('node_modules/mock-package-export-unicode-prefix/index.js')) {
      return 'const μexport = 1; export const a = μexport;';
    }
    if (filePath.endsWith('node_modules/mock-package-export-unicode-suffix/index.js')) {
      return 'const exportÉ = 1; export const a = exportÉ;';
    }
    if (filePath.endsWith('node_modules/mock-package-export-private-field/index.js')) {
      return 'class A { #export = 1; get v() { return this.#export } } export const a = new A().v;';
    }
    if (filePath.endsWith('node_modules/mock-package-export-in-identifiers/index.js')) {
      return [
        'const $export = globalThis;',
        'class $1dfb119a$export$cc77c4ff {}',
        '$export.formatters = [$1dfb119a$export$cc77c4ff];',
        'export {$1dfb119a$export$cc77c4ff as NumberFormatter};',
      ].join('\n');
    }
    if (filePath.endsWith('node_modules/mock-package-export-method-call/index.js')) {
      return [
        'class BaseCreator {',
        '  export(userParams) { return userParams; }',
        '}',
        'const key = globalThis.crypto.subtle;',
        'export function toJwk() {',
        "  return key.export({ format: 'jwk' });",
        '}',
      ].join('\n');
    }
    if (filePath.endsWith('node_modules/mock-package-export-member-assignment/index.js')) {
      // The bundled form of `enum Action { export = 'export' }`.
      return [
        "var Action = ((e) => ((e.export = 'export'), e))(Action || {});",
        'export const answer = 42;',
        'export { Action };',
      ].join('\n');
    }
    if (
      filePath.endsWith('node_modules/lit/package.json') ||
      filePath.endsWith('/lit/package.json')
    ) {
      return JSON.stringify({
        name: 'lit',
        exports: {
          '.': './index.js',
          './directives/class-map.js': './directives/class-map.js',
        },
      });
    }
    if (filePath.endsWith('node_modules/lit/index.js') || filePath.endsWith('/lit/index.js')) {
      return 'export const useCounter = () => 1; export function useLogger() {}';
    }
    if (
      filePath.endsWith('node_modules/lit/directives/class-map.js') ||
      filePath.endsWith('/lit/directives/class-map.js')
    ) {
      return 'export const useCounter = () => 1; export function useLogger() {}';
    }
    if (
      filePath.endsWith('node_modules/mock-package-esm-only/package.json') ||
      filePath.endsWith('/mock-package-esm-only/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-esm-only',
        exports: {
          './stores': {
            import: './dist/stores.js',
          },
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-esm-only/dist/stores.js')) {
      return 'export const useCounter = () => 1; export function useLogger() {}';
    }
    if (
      filePath.endsWith('node_modules/mock-package-typeonly/package.json') ||
      filePath.endsWith('/mock-package-typeonly/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-typeonly',
        type: 'module',
        module: './src/index.jsx',
        exports: {
          '.': './src/index.jsx',
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-typeonly/src/index.jsx')) {
      return `// __TYPE_ONLY_EXPORT__
export { type TestType, SharedCounter2 } from './foo';`;
    }
    if (
      filePath.endsWith('node_modules/mock-package-runtime-type/package.json') ||
      filePath.endsWith('/mock-package-runtime-type/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-runtime-type',
        type: 'module',
        module: './src/index.js',
        exports: {
          '.': './src/index.js',
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-runtime-type/src/index.js')) {
      return `// __RUNTIME_TYPE_EXPORT__
export const type = 1;
export const other = 2;`;
    }
    if (
      filePath.endsWith('node_modules/mock-package-reexport-type/package.json') ||
      filePath.endsWith('/mock-package-reexport-type/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-reexport-type',
        type: 'module',
        module: './src/index.js',
        exports: {
          '.': './src/index.js',
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-reexport-type/src/index.js')) {
      return `// __RUNTIME_REEXPORT_TYPE__
export { type, other } from './foo';`;
    }
    if (
      filePath.endsWith('node_modules/mock-package-generator-export/package.json') ||
      filePath.endsWith('/mock-package-generator-export/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-generator-export',
        type: 'module',
        module: './src/index.js',
        exports: {
          '.': './src/index.js',
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-generator-export/src/index.js')) {
      return `export function*loader() {
  yield 1;
}`;
    }
    if (
      filePath.endsWith('node_modules/mock-package-enum-destructure/package.json') ||
      filePath.endsWith('/mock-package-enum-destructure/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-enum-destructure',
        type: 'module',
        module: './src/index.js',
        exports: {
          '.': './src/index.js',
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-enum-destructure/src/index.js')) {
      return `export abstract class Base {}
export const enum Direction { Up }
export module LegacyModule {}
export enum Color {
  Red = 'red',
  Blue = 'blue',
}
const actions = { addItem: () => {}, removeItem: () => {}, reset: () => {} };
export const { addItem: createActionAddItem, removeItem: createActionRemoveItem, ...restActions } = actions;
const tuple = [1, 2, 3];
export const [firstItem, ...restItems] = tuple;`;
    }
    if (
      filePath.endsWith('node_modules/mock-package-browser-conditional/package.json') ||
      filePath.endsWith('/mock-package-browser-conditional/package.json')
    ) {
      return JSON.stringify({
        name: 'mock-package-browser-conditional',
        exports: {
          '.': {
            node: {
              import: './dist/server.js',
            },
            worker: {
              import: './dist/worker.js',
            },
            browser: {
              import: './dist/browser.js',
            },
            import: './dist/browser.js',
          },
        },
      });
    }
    if (filePath.endsWith('node_modules/mock-package-browser-conditional/dist/browser.js')) {
      return '// module.exports = legacy;\nexport const clientOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-browser-conditional/dist/server.js')) {
      return 'export const serverOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-browser-conditional/dist/worker.js')) {
      return 'export const workerOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-mode-conditional/dist/development.js')) {
      return 'export const developmentOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-mode-conditional/dist/production.js')) {
      return 'export const productionOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-mode-conditional/dist/default.js')) {
      return 'export const defaultOnly = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-dual-shape/dist/browser.js')) {
      return 'export const browserNamed = true;';
    }
    if (filePath.endsWith('node_modules/mock-package-cjs-comment/index.js')) {
      return "// export const phantom = 1;\nmodule['exports'] = { real: 1 };";
    }
    if (filePath.endsWith('node_modules/react/jsx-runtime.js')) {
      return "module.exports = require('./cjs/react-jsx-runtime.production.min.js');";
    }
    if (filePath.endsWith('/repo/packages/workspace-shared-lib/package.json')) {
      return JSON.stringify({ name: 'workspace-shared-lib' });
    }
    if (filePath.endsWith('/repo/packages/workspace-unknown-exports/package.json')) {
      return JSON.stringify({ name: 'workspace-unknown-exports' });
    }
    if (filePath.endsWith('/repo/packages/workspace-unknown-exports/src/index.ts')) {
      return "export default {}; export * from 'unresolved-workspace-module';";
    }
    if (filePath.endsWith('/repo/packages/workspace-name-mismatch/package.json')) {
      return JSON.stringify({ name: 'different-package-name' });
    }
    if (filePath.endsWith('/repo/packages/workspace-cycle-a/package.json')) {
      return JSON.stringify({
        name: 'workspace-cycle-a',
        dependencies: { 'workspace-cycle-b': 'workspace:*' },
      });
    }
    if (filePath.endsWith('/repo/packages/workspace-cycle-b/package.json')) {
      return JSON.stringify({
        name: 'workspace-cycle-b',
        dependencies: { 'workspace-cycle-a': 'workspace:*' },
      });
    }
    if (filePath.endsWith('/repo/packages/workspace-producer/src/index.ts')) {
      return 'export const useProducer = () => 1; export function createProducer() {}';
    }
    if (filePath.endsWith('/repo/packages/workspace-dual-format/package.json')) {
      return JSON.stringify({
        name: 'workspace-dual-format',
        exports: {
          '.': {
            import: { default: './dist/index.js' },
            require: { default: './dist/index.cjs' },
          },
        },
      });
    }
    if (filePath.endsWith('/repo/packages/workspace-dual-format/dist/index.js')) {
      return 'export const sharedValue = 42; export function increment() { return sharedValue + 1; }';
    }
    if (filePath.endsWith('/repo/packages/custom-shared-source/index.ts')) {
      return `export const sharedValue = 'shared';
              export function useSharedFeature() {
                return sharedValue;
              }`;
    }
    if (filePath.endsWith('/repo/packages/nodenext-shared-source/index.ts')) {
      return "export * from './context.js';";
    }
    if (filePath.endsWith('/repo/packages/nodenext-shared-source/context.ts')) {
      return 'export const ValueContext = {}; export function useValue() { return ValueContext; }';
    }
    if (filePath.endsWith('/repo/packages/cached-shared-source/index.ts')) {
      return "export * from './leaf';";
    }
    if (filePath.endsWith('/repo/packages/cached-shared-source/leaf.ts')) {
      return 'export const leafValue = true;';
    }
    if (filePath.endsWith('/mock-package-browser-esm-internal-cjs/index.js')) {
      return `const internalModule = { exports: {} };
((t) => {
  t.exports = { internal: true };
})(internalModule);
window.__internalState = internalModule.exports;
export const namedValue = 'named ESM export';`;
    }
    if (filePath.endsWith('/repo/packages/esm-local-module-param.js')) {
      // Bundlers emit helpers whose parameters are named `module`/`exports`.
      // Those local bindings must not classify a valid ESM entry as CommonJS.
      return `export const namedValue = 'named ESM export';
(function (module, exports) {
  module.exports = { internal: true };
  exports.flag = true;
})({ exports: {} }, {});`;
    }
    if (filePath.endsWith('/repo/packages/esm-local-exports-param.js')) {
      return `export const namedValue = 'named ESM export';
function applyHelper(exports) {
  exports.flag = true;
}
applyHelper({});`;
    }
    if (filePath.endsWith('/repo/packages/esm-plain-named-export.js')) {
      return `export const namedValue = 'named ESM export';
export default { namedValue };`;
    }
    if (filePath.endsWith('/repo/packages/esm-rspack-bundle.js')) {
      // Shape of rspack library output: module-scoped `module`/`exports`
      // bindings in the runtime, then an ESM export list.
      return `var __webpack_modules__ = ({
  418(module) {
    var exports = { a: 'x' };
    module.exports = exports;
  },
});
function __webpack_require__(id) { /* runtime */ }
__webpack_require__.d = (exports, getters) => {};
const __webpack_exports__namedValue = 'named ESM export';
export { __webpack_exports__namedValue as namedValue };`;
    }
    if (filePath.endsWith('/repo/packages/cjs-class-field-keywords.js')) {
      // Class fields may be named after the keywords without being declarations.
      return `"use strict";
class Options {
  export = true;
  import = false;
}
module.exports = { namedValue: new Options().export };`;
    }
    if (filePath.endsWith('/repo/packages/cjs-dollar-export-binding.js')) {
      // core-js 2 style: a top-level `$export` binding is not an export declaration.
      return `"use strict";
var $export = require('./_export');
module.exports = { namedValue: typeof $export };`;
    }
    if (filePath.endsWith('/repo/packages/cjs-module-exports.js')) {
      return `"use strict";
module.exports = { namedValue: 'named CommonJS export' };`;
    }
    if (filePath.endsWith('/repo/packages/cjs-esm-keyword-lookalikes.js')) {
      // CommonJS may use `import`/`export` as calls, members, and keys.
      return `"use strict";
const loadLater = () => import('./lazy.js');
const options = { import: true, export: false };
const exporter = { export() {} };
exporter.export();
module.exports = { namedValue: options.import, loadLater };`;
    }
    throw new Error(`Unexpected readFileSync path: ${filePath}`);
  }),
  realpathSync: Object.assign(
    vi.fn((filePath: string) =>
      filePath.replace(
        '/repo/apps/remote/node_modules/workspace-esm-symlink',
        '/repo/packages/workspace-esm-symlink'
      )
    ),
    {
      native: vi.fn((filePath: string) =>
        filePath.replace(
          '/repo/apps/remote/node_modules/workspace-esm-symlink',
          '/repo/packages/workspace-esm-symlink'
        )
      ),
    }
  ),
  statSync: vi.fn(() => ({
    isDirectory: () => false,
  })),
}));

// Mock module/createRequire to return specific named exports
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (from: string | URL) => {
      createRequireSpy(from);
      const fromPath = String(from);
      const req = ((request: string) => {
        // Callers require the path that `req.resolve` below returned.
        const pkg = request.replace(/^\/resolved\//, '');
        if (pkg === 'mock-package-side-effect') {
          // Opens a real loop-keeping handle at require time, the way
          // react-dom/server.browser does, so containment is exercised rather
          // than simulated. The onmessage assignment is what refs the port — a
          // bare MessageChannel does not keep the event loop alive.
          sideEffectChannels.push(openLoopKeepingChannel());
          return { sideEffectExport: 1, default: {}, __esModule: true };
        }
        if (pkg === 'mock-package-side-effect-throws') {
          sideEffectChannels.push(openLoopKeepingChannel());
          throw new Error('side effect ran, then module failed to evaluate');
        }
        if (pkg === 'mock-package-with-reserved') {
          return {
            delete: 1,
            get: 2,
            request: 3,
            default: 4,
            __esModule: true,
          };
        }
        if (pkg === 'mock-package-js-keywords') {
          return {
            class: 1,
            function: 2,
            await: 3,
            default: 4,
            __esModule: true,
          };
        }
        if (pkg === 'mock-package-unicode') {
          return {
            ångstrom: 1,
            café: 2,
            default: 3,
            __esModule: true,
          };
        }
        if (pkg === 'mock-package-string-export') {
          return {
            'foo-bar': 1,
            default: {},
            __esModule: true,
          };
        }
        if (pkg.endsWith('/mock-package-cjs-comment/index.js')) {
          return {
            real: 1,
            default: {},
            __esModule: true,
          };
        }
        if (pkg.endsWith('/mock-package-browser-esm-internal-cjs/index.js')) {
          throw new ReferenceError('window is not defined');
        }
        if (pkg.endsWith('/cjs-module-exports.js')) {
          return { namedValue: 'named CommonJS export' };
        }
        if (pkg.endsWith('/cjs-esm-keyword-lookalikes.js')) {
          return { namedValue: true, loadLater: () => undefined };
        }
        if (pkg.endsWith('/cjs-dollar-export-binding.js')) {
          return { namedValue: 'function' };
        }
        if (pkg.endsWith('/cjs-class-field-keywords.js')) {
          return { namedValue: true };
        }
        if (
          pkg.endsWith('/esm-rspack-bundle.js') ||
          pkg.endsWith('/esm-local-module-param.js') ||
          pkg.endsWith('/esm-local-exports-param.js') ||
          pkg.endsWith('/esm-plain-named-export.js')
        ) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg.endsWith('/mock-package-cjs-star-entry/index.cjs')) {
          return {
            fromCommonJs: true,
          };
        }
        if (pkg.endsWith('/mock-package-empty-cjs-star-entry/models.cjs')) {
          return { __esModule: true };
        }
        if (pkg.endsWith('/repo/packages/hidden.cjs')) {
          throw new ReferenceError('window is not defined');
        }
        if (pkg.endsWith('/react/jsx-runtime.js')) {
          return {
            Fragment: Symbol.for('react.fragment'),
            jsx: () => undefined,
            jsxs: () => undefined,
          };
        }
        if (pkg.endsWith('/typescript-cjs-barrel.js')) {
          return {
            typescriptNamed: 1,
            default: {},
            __esModule: true,
          };
        }
        if (pkg.endsWith('/babel-cjs-barrel.js')) {
          return {
            babelNamed: 1,
            default: {},
            __esModule: true,
          };
        }
        if (pkg.endsWith('/default-only-cjs-lookalikes.js')) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg === 'workspace-producer') {
          return {
            useProducer: () => 1,
            createProducer: () => ({}),
            default: {},
            __esModule: true,
          };
        }
        if (pkg === 'transitive-pkg') {
          throw new Error('MODULE_NOT_FOUND');
        }
        if (pkg === 'host-only-dep') {
          throw new Error('MODULE_NOT_FOUND');
        }
        if (pkg === 'mock-package-esm-only/stores') {
          const error = new Error('ERR_PACKAGE_PATH_NOT_EXPORTED');
          (error as Error & { code?: string }).code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
          throw error;
        }
        if (pkg === 'lit' || pkg.startsWith('lit/')) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg === 'mock-package-typeonly' || pkg.startsWith('mock-package-typeonly/')) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg === 'mock-package-runtime-type' || pkg.startsWith('mock-package-runtime-type/')) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg === 'mock-package-reexport-type' || pkg.startsWith('mock-package-reexport-type/')) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (
          pkg === 'mock-package-generator-export' ||
          pkg.startsWith('mock-package-generator-export/')
        ) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (
          pkg === 'mock-package-enum-destructure' ||
          pkg.startsWith('mock-package-enum-destructure/')
        ) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (
          pkg === 'mock-package-browser-conditional' ||
          pkg.startsWith('mock-package-browser-conditional/')
        ) {
          const error = new Error('ERR_REQUIRE_ESM');
          (error as Error & { code?: string }).code = 'ERR_REQUIRE_ESM';
          throw error;
        }
        if (pkg === 'use-sync-external-store/shim/with-selector') {
          // CJS shim: snapshots React's hooks at evaluation time, so it must
          // load after `react` rather than concurrently with it.
          return { useSyncExternalStoreWithSelector: () => undefined };
        }
        return {};
      }) as MockRequire;

      req.resolve = Object.assign(
        (pkg: string) => {
          if (pkg === 'missing-project-only') {
            throw new Error('MODULE_NOT_FOUND');
          }
          if (pkg === 'transitive-pkg') {
            if (!fromPath.includes('/repo/package.json')) {
              throw new Error('MODULE_NOT_FOUND');
            }
            return '/repo/packages/pkg-b/dist/index.js';
          }
          if (pkg === 'workspace-parent-dual-format') {
            if (!fromPath.includes('/repo/package.json')) {
              throw new Error('MODULE_NOT_FOUND');
            }
            return '/repo/packages/workspace-parent-dual-format/dist/index.cjs';
          }
          if (pkg === 'mock-package-esm-only/stores' || pkg === 'mock-package-esm-only') {
            return '/repo/apps/remote/node_modules/mock-package-esm-only/dist/stores.js';
          }
          if (pkg === 'mock-package-subpath/feature') {
            return '/repo/apps/remote/node_modules/mock-package-subpath/dist/require-feature.js';
          }
          if (pkg === 'lit') {
            return '/repo/apps/remote/node_modules/lit/index.js';
          }
          if (pkg === 'lit/directives/class-map.js') {
            return '/repo/apps/remote/node_modules/lit/directives/class-map.js';
          }
          if (pkg === 'mock-package-typeonly' || pkg.startsWith('mock-package-typeonly/')) {
            return '/repo/apps/remote/node_modules/mock-package-typeonly/src/index.jsx';
          }
          if (pkg === 'mock-package-runtime-type' || pkg.startsWith('mock-package-runtime-type/')) {
            return '/repo/apps/remote/node_modules/mock-package-runtime-type/src/index.js';
          }
          if (pkg === 'workspace-shared-lib') {
            return '/repo/packages/workspace-shared-lib/src/index.tsx';
          }
          if (pkg === 'workspace-unknown-exports') {
            return '/repo/packages/workspace-unknown-exports/src/index.ts';
          }
          if (pkg === 'workspace-esm-symlink') {
            const error = new Error('ERR_PACKAGE_PATH_NOT_EXPORTED');
            (error as Error & { code?: string }).code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
            throw error;
          }
          if (pkg === 'workspace-name-mismatch') {
            return '/repo/packages/workspace-name-mismatch/src/index.ts';
          }
          if (pkg === 'workspace-cycle-a') {
            return '/repo/packages/workspace-cycle-a/src/index.ts';
          }
          if (pkg === 'workspace-cycle-b') {
            return '/repo/packages/workspace-cycle-b/src/index.ts';
          }
          if (pkg === 'workspace-producer' || pkg.startsWith('workspace-producer/')) {
            return '/repo/packages/workspace-producer/src/index.ts';
          }
          if (pkg === 'workspace-consumer') {
            return '/repo/packages/workspace-consumer/src/index.ts';
          }
          if (pkg === 'workspace-dual-format') {
            return '/repo/packages/workspace-dual-format/dist/index.cjs';
          }
          if (
            pkg === 'mock-package-reexport-type' ||
            pkg.startsWith('mock-package-reexport-type/')
          ) {
            return '/repo/apps/remote/node_modules/mock-package-reexport-type/src/index.js';
          }
          if (
            pkg === 'mock-package-generator-export' ||
            pkg.startsWith('mock-package-generator-export/')
          ) {
            return '/repo/apps/remote/node_modules/mock-package-generator-export/src/index.js';
          }
          if (
            pkg === 'mock-package-browser-conditional' ||
            pkg.startsWith('mock-package-browser-conditional/')
          ) {
            return '/repo/apps/remote/node_modules/mock-package-browser-conditional/dist/server.js';
          }
          return `/resolved/${pkg}`;
        },
        { paths: vi.fn() }
      );

      return req;
    },
  };
});

describe('writeLoadShareModule', () => {
  beforeEach(() => {
    writeSyncSpy.mockClear();
    mfWarnSpy.mockClear();
    hasPackageDependencyMock.mockReset();
    hasPackageDependencyMock.mockReturnValue(false);
    packageDetectionCwdMock.mockReset();
    packageDetectionCwdMock.mockReturnValue('/repo/apps/remote');
    createRequireSpy.mockClear();
    currentOptions = normalizeModuleFederationOptions({ name: 'test' });
    setTreeShakingBuildMode(false, getNormalizeModuleFederationOptions());
  });

  it('should alias named exports instead of using bare identifiers to avoid syntax errors', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls[0][0];

    expectLiveSingletonProxy(generatedCode, pkg, ['delete', 'get', 'request']);
  });

  it('uses live exported bindings for eager singleton proxies with known named exports', () => {
    const pkg = 'mock-package-browser-conditional';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const cacheDescriptor =
      '{"canonical":"default:mock-package-browser-conditional","aliases":["mock-package-browser-conditional"]}';

    expect(generatedCode).toContain('let __mfDefaultExport;');
    expect(generatedCode).toContain('let __mf_0;');
    expect(generatedCode).toContain('const __mfApplySharedExports = (mod) => {');
    expect(generatedCode).toContain('__mf_0 = mod["clientOnly"];');
    expect(generatedCode).toContain(
      `__mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedExports);`
    );
    expect(generatedCode).toContain('__mfApplySharedExports(exportModule);');
    expect(generatedCode).toContain('export { __mfDefaultExport as default };');
    expect(generatedCode).toContain('export { __mf_0 as clientOnly };');
    expect(generatedCode).not.toContain('const { clientOnly: __mf_0 } = exportModule;');
  });

  it('forwards mutable exports only when the provider is necessarily local', () => {
    const pkg = 'mock-package-mutable-barrel';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());
    const prebuildCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(prebuildCode).toContain(
      'export { currentInstance } from "mock-package-mutable-barrel";'
    );
    expect(prebuildCode).not.toContain('__mfPrebuildExports["currentInstance"]');

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());
    const loadShareCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(loadShareCode).toContain('export { currentInstance } from "mock-import-id";');
    expect(loadShareCode).not.toContain('mod["currentInstance"]');
    expect(loadShareCode).toContain('mod["stable"]');
    expect(loadShareCode).toContain('mod["getCurrent"]');

    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.ts' },
    });
    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());
    const selectablePrebuildCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(selectablePrebuildCode).toContain('__mfPrebuildExports["currentInstance"]');
    expect(selectablePrebuildCode).not.toContain(
      'export { currentInstance } from "mock-package-mutable-barrel";'
    );

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());
    const selectableLoadShareCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(selectableLoadShareCode).toContain('mod["currentInstance"]');
    expect(selectableLoadShareCode).not.toContain(
      'export { currentInstance } from "mock-import-id";'
    );
  });

  it('caches the mutable export walk across repeated shared resolves', () => {
    const pkg = 'mock-package-mutable-barrel';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };
    const readFileSyncMock = vi.mocked(readFileSync);
    const countMutableReads = () =>
      readFileSyncMock.mock.calls.filter(([filePath]) =>
        String(filePath).endsWith('node_modules/mock-package-mutable-source/index.js')
      ).length;

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());
    const initialReads = countMutableReads();
    expect(initialReads).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());
      writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());
    }
    expect(countMutableReads()).toBe(initialReads);
    expect(writeSyncSpy.mock.calls.at(-1)?.[0] as string).toContain(
      'export { currentInstance } from "mock-package-mutable-barrel";'
    );

    invalidateSharedExportInspectionCache('/repo/apps/remote/src/App.ts');
    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());
    expect(countMutableReads()).toBeGreaterThan(initialReads);
  });

  it('aliases reserved named exports in prebuild wrappers instead of declaring them', () => {
    writePreBuildLibPath(
      'mock-package-with-reserved',
      undefined,
      getNormalizeModuleFederationOptions()
    );

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('export const delete');
    expect(generatedCode).toContain('const __mf_0 = __mfPrebuildExports["delete"];');
    expect(generatedCode).toContain('const __mf_1 = __mfPrebuildExports["get"];');
    expect(generatedCode).toContain('const __mf_2 = __mfPrebuildExports["request"];');
    expect(generatedCode).toContain(
      'export { __mf_0 as delete, __mf_1 as get, __mf_2 as request };'
    );
  });

  it('aliases JavaScript keyword named exports in prebuild wrappers', () => {
    writePreBuildLibPath(
      'mock-package-js-keywords',
      undefined,
      getNormalizeModuleFederationOptions()
    );

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('export const class');
    expect(generatedCode).not.toContain('export const function');
    expect(generatedCode).not.toContain('export const await');
    expect(generatedCode).toContain('const __mf_0 = __mfPrebuildExports["class"];');
    expect(generatedCode).toContain('const __mf_1 = __mfPrebuildExports["function"];');
    expect(generatedCode).toContain('const __mf_2 = __mfPrebuildExports["await"];');
    expect(generatedCode).toContain(
      'export { __mf_0 as class, __mf_1 as function, __mf_2 as await };'
    );
  });

  it('keeps an uninspectable configured prebuild source authoritative', () => {
    const mockShareItem: ShareItem = {
      name: 'mock-package-with-reserved',
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/abs/mock-package-with-reserved/index.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writePreBuildLibPath(
      'mock-package-with-reserved',
      mockShareItem,
      getNormalizeModuleFederationOptions()
    );

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfPrebuildExports from "/abs/mock-package-with-reserved/index.js";'
    );
    expect(generatedCode).toContain('export * from "/abs/mock-package-with-reserved/index.js";');
    expect(generatedCode).not.toContain('__mfPrebuildNamespace');
    expect(generatedCode).not.toContain('__mf_0 as delete');
  });

  it('detects prebuild named exports from shareConfig.import when it points at a non-package module', () => {
    const pkg = '@repo/custom-shared-source';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/custom-shared-source',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfPrebuildNamespace from "/repo/packages/custom-shared-source";'
    );
    expect(generatedCode).toContain('const __mf_0 = __mfPrebuildExports["sharedValue"];');
    expect(generatedCode).toContain('const __mf_1 = __mfPrebuildExports["useSharedFeature"];');
    expect(generatedCode).toContain(
      'export { __mf_0 as sharedValue, __mf_1 as useSharedFeature };'
    );
    expect(generatedCode).not.toContain('export * from "/repo/packages/custom-shared-source"');
  });

  it('resolves NodeNext star re-exports (./context.js -> context.ts) in shareConfig.import', () => {
    const pkg = '@repo/nodenext-shared-source';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/nodenext-shared-source',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).toContain('const __mf_0 = __mfPrebuildExports["ValueContext"];');
    expect(generatedCode).toContain('const __mf_1 = __mfPrebuildExports["useValue"];');
    expect(generatedCode).not.toContain('export * from "/repo/packages/nodenext-shared-source"');
  });

  it('inspects a configured shared source once', () => {
    const shareItem: ShareItem = {
      name: '@repo/cached-shared-source',
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/cached-shared-source',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };
    const readFileSyncMock = vi.mocked(readFileSync);
    readFileSyncMock.mockClear();

    getSharedNamedExports(shareItem.name, shareItem, ['cache-regression']);
    getSharedNamedExports(shareItem.name, shareItem, ['cache-regression']);

    expect(
      readFileSyncMock.mock.calls.filter(([filePath]) =>
        String(filePath).includes('/repo/packages/cached-shared-source/')
      )
    ).toHaveLength(2);
  });

  it('reinspects configured shared sources after a workspace change', () => {
    const shareItem: ShareItem = {
      name: '@repo/cached-shared-source',
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/cached-shared-source',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };
    const readFileSyncMock = vi.mocked(readFileSync);
    const originalRead = readFileSyncMock.getMockImplementation() as typeof readFileSync;
    let source = 'export const before = true;';
    readFileSyncMock.mockImplementation(((filePath: string, ...args: unknown[]) =>
      String(filePath).endsWith('/repo/packages/cached-shared-source/leaf.ts')
        ? source
        : (originalRead as (...args: unknown[]) => unknown)(
            filePath,
            ...args
          )) as typeof readFileSync);

    try {
      expect(getSharedNamedExports(shareItem.name, shareItem, ['invalidation-regression'])).toEqual(
        ['before']
      );
      source = 'export const after = true;';
      invalidateSharedExportInspectionCache('/repo/packages/cached-shared-source/leaf.ts');
      expect(getSharedNamedExports(shareItem.name, shareItem, ['invalidation-regression'])).toEqual(
        ['after']
      );
    } finally {
      readFileSyncMock.mockImplementation(originalRead);
    }
  });

  it('inlines a build-only cache bootstrap without importing runtimeInit', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfCacheGlobalKey =');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:mock-package-with-reserved","aliases":["mock-package-with-reserved"]})'
    );
    expect(generatedCode).not.toContain('await ');
    expect(generatedCode).not.toContain('import { initPromise } from');
    expect(generatedCode).not.toContain('require("mock-import-id")');
  });

  it('keys non-singleton shared cache by version so incompatible versions can coexist', () => {
    const pkg = 'zustand';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '4.5.7',
      shareConfig: {
        singleton: false,
        strictVersion: false,
        requiredVersion: '^4.5.5',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('"canonical":"default:zustand","aliases":["zustand"]');
    expect(generatedCode).toContain('"canonical":"default:zustand@4.5.7"');
    expect(generatedCode).toContain('"aliases":["zustand@4.5.7"]');
  });

  it('uses shared cache compatibility helpers in loadShare modules', () => {
    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.7',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.7',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfGetSharedCacheDescriptor =');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:react","aliases":["react"]})'
    );
    expect(generatedCode).toContain(
      '__mfWriteSharedCache(__mfModuleCache.share, {"canonical":"default:react","aliases":["react"]}, exportModule, "test")'
    );
    expect(generatedCode).toContain('Object.defineProperty(__mfReactInternals, "A"');
    expect(generatedCode).toContain('typeof next.getOwner !== "function"');
    expect(generatedCode).not.toContain(
      'let exportModule = __mfModuleCache.share["default:react"]'
    );
  });

  it('unwraps default exports for shared ESM modules', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['delete', 'get', 'request']);
  });

  it('uses shareConfig.import as the concrete import source when provided', () => {
    const pkg = 'transitive-pkg';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/abs/pkg-b/dist/index.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('import * as __mfLocalShare from "/abs/pkg-b/dist/index.js";');
    expect(generatedCode).toContain('export * from "/abs/pkg-b/dist/index.js"');
    expect(generatedCode).not.toContain('import "mock-import-id";');
  });

  it('detects loadShare named exports from shareConfig.import when it points at a non-package module', () => {
    const pkg = '@repo/custom-shared-source';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/custom-shared-source',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/custom-shared-source";'
    );
    expectLiveSingletonProxy(generatedCode, pkg, ['sharedValue', 'useSharedFeature']);
    expect(generatedCode).not.toContain('export * from "/repo/packages/custom-shared-source"');
    expect(generatedCode).not.toContain('mock-import-id');
  });

  it.each([
    ['rebinds', 'version-first', true],
    ['does not rebind', 'loaded-first', false],
  ])(
    '%s a non-singleton proxy to later cache writes with %s (#1503)',
    (_, shareStrategy, rebinds) => {
      currentOptions = normalizeModuleFederationOptions({
        name: 'test',
        shareStrategy: shareStrategy as any,
      });
      const pkg = 'mock-package-star-entry';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: {
          import: '/repo/packages/mock-package-star-entry.js',
          singleton: false,
          strictVersion: false,
          requiredVersion: '^1.0.0',
        },
        scope: 'default',
      };

      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      const cacheDescriptor = JSON.stringify({
        canonical: `default:${pkg}@1.0.0`,
        aliases: [`${pkg}@1.0.0`],
      });

      expect(generatedCode).toContain(
        'export { __mf_0 as directExport, __mf_1 as fromStar, __mf_2 as anotherFromStar };'
      );
      if (rebinds) {
        expect(generatedCode).toContain(
          `__mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedExports);`
        );
        expect(generatedCode).not.toMatch(/const \{[^}]+\} = exportModule;/);
      } else {
        expect(generatedCode).not.toContain('__mfSubscribeSharedCache(__mfModuleCache.share');
        expect(generatedCode).toMatch(/const \{[^}]+\} = exportModule;/);
      }
    }
  );

  it('detects named exports from package star re-exports in shareConfig.import', () => {
    const pkg = 'mock-package-star-entry';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/mock-package-star-entry.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['directExport', 'fromStar', 'anotherFromStar']);
  });

  it('keeps an uninspectable configured singleton proxy on one local module', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/missing/mock-package-with-reserved/index.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/missing/mock-package-with-reserved/index.js";'
    );
    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export default __mfDefaultExport;');
    expect(generatedCode).toContain('export * from "/missing/mock-package-with-reserved/index.js"');
    expect(generatedCode).not.toContain('__mfSubscribeSharedCache(__mfModuleCache.share');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as delete');
  });

  it('keeps a complete default-only ESM singleton live across cache replacement', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/default-only.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfApplySharedDefaultExport = (mod) => {');
    expect(generatedCode).toContain('__mfApplySharedDefaultExport(exportModule);');
    expect(generatedCode).toContain('export { __mfDefaultExport as default };');
    expect(generatedCode).toContain('export * from "/repo/packages/default-only.js"');
    expect(generatedCode).not.toContain('let current = __mfLocalShare;');
    expect(generatedCode).not.toContain('phantom');
  });

  it('ignores erased TypeScript exports when determining live proxy coverage', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/default-only-type-exports.ts';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfApplySharedDefaultExport = (mod) => {');
    expect(generatedCode).toContain(`export * from ${JSON.stringify(importPath)}`);
    expect(generatedCode).not.toContain('let current = __mfLocalShare;');
    expect(generatedCode).not.toContain('Phantom');
    expect(generatedCode).not.toContain('declaredOnly');
  });

  it.each([
    [
      'star',
      '/repo/packages/minified-star-export.js',
      ['directExport', 'fromStar', 'anotherFromStar'],
    ],
    ['namespace', '/repo/packages/minified-namespace-export.js', ['directExport', 'ns']],
  ])(
    'detects named exports from a minified %s re-export without whitespace',
    (_syntax, importPath, expectedExports) => {
      const pkg = 'mock-package-with-reserved';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: {
          import: importPath,
          singleton: true,
          strictVersion: false,
          requiredVersion: '^1.0.0',
        },
        scope: 'default',
      };

      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

      expectLiveSingletonProxy(generatedCode, pkg, expectedExports);
      expect(generatedCode).not.toContain('let current = __mfLocalShare;');
    }
  );

  it('detects named exports from a comment-separated star re-export', () => {
    const importPath = '/repo/packages/comment-separated-star-export.js';
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['fromStar', 'anotherFromStar']);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it.each([
    ['block comments', 'export/* comment */const/* name */value = 1;', ['value']],
    ['line comments', 'export// comment\nconst// name\nvalue = 1;', ['value']],
  ])('keeps complete export coverage with %s', (_syntax, source, expectedExports) => {
    const importPath = '/repo/packages/cached-shared-source/leaf.ts';
    const shareItem: ShareItem = {
      name: 'commented-shared',
      from: '',
      version: '1.0.0',
      scope: 'default',
      shareConfig: { import: importPath, singleton: true, requiredVersion: '^1.0.0' },
    };
    const readFileSyncMock = vi.mocked(readFileSync);
    const originalRead = readFileSyncMock.getMockImplementation() as typeof readFileSync;
    readFileSyncMock.mockImplementation(((filePath: string, ...args: unknown[]) =>
      String(filePath) === importPath
        ? source
        : (originalRead as (...args: unknown[]) => unknown)(
            filePath,
            ...args
          )) as typeof readFileSync);
    invalidateSharedExportInspectionCache(importPath);
    try {
      expect(getSharedNamedExports(shareItem.name, shareItem)).toEqual(expectedExports);
    } finally {
      readFileSyncMock.mockImplementation(originalRead);
      invalidateSharedExportInspectionCache(importPath);
    }
  });

  it('ignores members named export in object and type literals', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/export-property-key.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['messages', 'visible']);
    expect(generatedCode).not.toContain('export * from "/repo/packages/export-property-key.ts"');
  });

  it('ignores comments between export property names and their punctuation', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/export-property-key-comments.ts';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['messages', 'visible']);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it('ignores unmatched export syntax in comments, strings, and regular expressions', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/default-only-export-lookalikes.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfApplySharedDefaultExport = (mod) => {');
    expect(generatedCode).toContain(`export * from ${JSON.stringify(importPath)}`);
    expect(generatedCode).not.toContain('let current = __mfLocalShare;');
  });

  it.each([
    ['TypeScript', '/repo/packages/typescript-cjs-barrel.js', 'typescriptNamed'],
    ['Babel', '/repo/packages/babel-cjs-barrel.js', 'babelNamed'],
  ])('uses runtime keys for %s-transpiled CommonJS barrels', (_transpiler, importPath, name) => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [name]);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it('ignores CommonJS export markers in comments, strings, and regular expressions', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/default-only-cjs-lookalikes.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfApplySharedDefaultExport = (mod) => {');
    expect(generatedCode).toContain(`export * from ${JSON.stringify(importPath)}`);
    expect(generatedCode).not.toContain('let current = __mfLocalShare;');
  });

  it('does not treat a default export with unresolved star exports as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/default-with-unknown-star.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export * from "/repo/packages/default-with-unknown-star.js"');
    expect(generatedCode).not.toContain('__mfSubscribeSharedCache(__mfModuleCache.share');
    expect(generatedCode).not.toContain('__mfApplySharedDefaultExport');
  });

  it('does not treat partial exports with an unresolved star as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/partial-with-unknown-star.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export * from "/repo/packages/partial-with-unknown-star.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('does not treat an ESM barrel over CommonJS as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/barrel-with-cjs-star.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export * from "/repo/packages/barrel-with-cjs-star.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
  });

  it('keeps TypeScript generic commas inside a single exported declarator', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/generic-initializer.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [
      'definitionRefRegistry',
      'createThing',
      'nestedRegistry',
      'identity',
      'assertedRegistry',
      'pick',
      'secondaryRegistry',
    ]);
    expect(generatedCode).not.toContain('export * from "/repo/packages/generic-initializer.ts"');
  });

  it('enumerates a later declarator after a generic initializer', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/generic-and-multi.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['first', 'second']);
    expect(generatedCode).not.toContain('export * from "/repo/packages/generic-and-multi.ts"');
  });

  it('does not confuse relational expressions with TypeScript type arguments', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/relational-multi-declarator.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['first', 'second']);
    expect(generatedCode).not.toContain(
      'export * from "/repo/packages/relational-multi-declarator.ts"'
    );
  });

  it('does not read type parameters of class expressions and conditional generics as exports', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/type-argument-followers.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [
      'Store',
      'Derived',
      'pick',
      'compared',
      'enabled',
      'fallback',
      'selected',
      'first',
      'second',
      'third',
      'fourth',
      'last',
    ]);
  });

  it('enumerates simple multi-declarator exports', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/multi-declarator.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['first', 'second']);
    expect(generatedCode).not.toContain('export * from "/repo/packages/multi-declarator.js"');
  });

  it('detects multi-declarators after postfix division expressions', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/postfix-multi-declarator.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['second']);
    expect(generatedCode).toContain(
      'export { first } from "/repo/packages/postfix-multi-declarator.js";'
    );
    expect(generatedCode).not.toContain(
      'export * from "/repo/packages/postfix-multi-declarator.js"'
    );
  });

  it('ignores export syntax in a default-exported regular expression', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/default-regex.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['value']);
  });

  it('ignores exports inside TypeScript namespace and declare module blocks', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/nested-ts-exports.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['Shapes', 'value']);
  });

  it.each([
    ['nested-ts-export-alias.ts', ['Shapes', 'value']],
    ['nested-ts-export-enum.ts', ['value']],
  ] as const)(
    'keeps the proxy live when only nested code uses export syntax (%s)',
    (file, names) => {
      const pkg = 'mock-package-with-reserved';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: {
          import: '/repo/packages/' + file,
          singleton: true,
          strictVersion: false,
          requiredVersion: '^1.0.0',
        },
        scope: 'default',
      };

      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expectLiveSingletonProxy(generatedCode, pkg, [...names]);
    }
  );

  it('does not read a member or identifier ending in export as an export', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/export-as-name.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['config', 'reexport']);
  });

  it.each([
    ['function f() {} /export const x = 1/.test(s);', undefined],
    ['export const A = <p>export let hidden = 1</p>;', undefined],
    ['export const A = <p> export {hidden}</p>;', undefined],
    ['@dec export class A {}', ['A', 'visible']],
    ['const pattern = /ok/', ['visible']],
    ['export const A = <p />', ['A', 'visible']],
    ['export const A = <h1>Hello, world</h1>', undefined],
    ['export const A = <p>use /* here</p>', undefined],
    ['export const A = <a>http://x.com</a>', ['A', 'visible']],
    ['export let A = 1\nx = 2, y = 3\nfoo(<p />)', ['A', 'visible']],
  ])('checks the context of a shared export in %s', (source, expected) => {
    const file = '/repo/packages/export-as-name.js';
    const item: ShareItem = {
      name: 'mock-package-with-reserved',
      from: '',
      version: '1.0.0',
      shareConfig: { import: file, singleton: true, requiredVersion: '^1.0.0' },
      scope: 'default',
    };
    invalidateSharedExportInspectionCache(file);
    try {
      vi.mocked(readFileSync).mockReturnValueOnce(`${source}\nexport const visible = 1;`);
      expect(getSharedNamedExports(item.name, item)).toEqual(expected);
      if (!expected) {
        writePreBuildLibPath(item.name, item, getNormalizeModuleFederationOptions());
        expect(writeSyncSpy.mock.calls.at(-1)?.[0]).toContain('export * from');
      }
    } finally {
      invalidateSharedExportInspectionCache(file);
    }
  });

  it('keeps semicolonless JSX exports live', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/semicolonless-jsx.jsx',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [
      'a',
      'withTheme',
      'Badge',
      'Inline',
      'b',
      'later',
    ]);
  });

  it('keeps the exports after an apostrophe in JSX text', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/jsx-apostrophe.jsx',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['Banner', 'value']);
  });

  it('does not treat string-named export lists as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/string-export-list.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/string-export-list.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as valid');
  });

  it('keeps named exports alongside a bare default re-export as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/default-reexport-list.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Regression (#918): `export { default } from './x'` must not abort the scan.
    // buttonBase (declaration) + buttonClasses (`as` alias) are detected; the bare
    // `default` is skipped rather than marking the scan incomplete.
    expectLiveSingletonProxy(generatedCode, pkg, ['buttonBase', 'buttonClasses']);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it('keeps an export list with a trailing comma as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const importPath = '/repo/packages/trailing-comma-export-list.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Regression (#990): a trailing comma in a multi-line export list (Prettier's
    // default formatting) produces an empty specifier when the list is split on
    // commas; it must be skipped rather than marking the scan incomplete.
    expectLiveSingletonProxy(generatedCode, pkg, ['first', 'second', 'alias']);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it('does not treat string-named namespace exports as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/string-namespace-export.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/string-namespace-export.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('does not treat nested destructuring exports as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/nested-destructuring.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/nested-destructuring.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('does not infer bogus exports from defaulted destructuring expressions', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/defaulted-destructuring.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/defaulted-destructuring.js"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
    expect(generatedCode).not.toContain('as fake');
  });

  it('does not treat typed destructuring exports as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/typed-destructuring.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/typed-destructuring.ts"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('does not treat decorated exports as complete', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/decorated-export.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('export * from "/repo/packages/decorated-export.ts"');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('treats TypeScript export-import aliases as unknown coverage', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/export-import-alias.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
    expect(generatedCode).not.toContain('__mf_0 as visible');
  });

  it('keeps unknown configured exports local in remote-only serve mode', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.ts' },
    });
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/missing/virtual-shared-module.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/missing/virtual-shared-module.js";'
    );
    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export * from "/missing/virtual-shared-module.js"');
    expect(generatedCode).not.toContain('__mfApplyLazyShareExports');
    expect(generatedCode).not.toContain('__mfTrackPendingShareLoad(');
  });

  it('statically imports unknown workspace exports in serve mode', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.ts' },
    });
    const pkg = 'workspace-unknown-exports';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/workspace-unknown-exports/src/index.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/workspace-unknown-exports/src/index.ts";'
    );
    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).not.toContain('__mfApplyLazyShareExports');
  });

  it('uses a direct local source for unknown workspace exports in build mode', () => {
    const pkg = 'workspace-unknown-exports';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const localSource = '/repo/packages/workspace-unknown-exports/src/index.ts';

    expect(generatedCode).toContain(`import * as __mfLocalShare from "${localSource}";`);
    expect(generatedCode).toContain(`export * from "${localSource}"`);
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('__mfApplySharedExports');
  });

  it('treats unsupported runtime export names as unknown coverage', () => {
    const pkg = 'mock-package-string-export';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('let current = __mfLocalShare;');
    expect(generatedCode).toContain('export * from "/resolved/mock-package-string-export"');
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('__mfApplySharedDefaultExport');
  });

  it('detects named exports from the ESM entry of configured bare import sources', () => {
    const pkg = 'mock-package-browser-conditional';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: pkg,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "mock-package-browser-conditional";'
    );
    expectLiveSingletonProxy(generatedCode, pkg, ['clientOnly']);
    expect(generatedCode).not.toContain('serverOnly');
  });

  it('uses cache-backed react output for Astro build output', () => {
    hasPackageDependencyMock.mockImplementation((pkg: string) => pkg === 'astro');

    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.4',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:react","aliases":["react"]})'
    );
    expect(generatedCode).not.toContain('providerModulePromise');
    expect(generatedCode).not.toContain('await ');
  });

  it('keeps later exports after multiline class and function headers', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/multiline-headers.ts',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [
      'Repo',
      'Child',
      'fn',
      'sym',
      'list',
      'isStore',
      'repoName',
      'childName',
      'fnName',
      'symName',
      'listName',
      'guardName',
    ]);
  });

  it('ends a semicolonless export declaration where the next statement starts', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: '/repo/packages/semicolonless-statements.js',
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, [
      'a',
      'b',
      'total',
      'counter',
      'kind',
      'method',
      'other',
      'tail',
    ]);
  });

  it('generates React 17 JSX runtime exports from the legacy subpath entry', () => {
    const pkg = 'react/jsx-runtime';
    const mockShareItem: ShareItem = {
      name: 'react',
      from: '',
      version: '17.0.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^17.0.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['Fragment', 'jsx', 'jsxs']);
    expect(generatedCode).not.toContain('createElement');
    // The shared-cache helpers probe `candidate.useState`, so check the export binding only.
    expect(generatedCode).not.toContain('mod["useState"]');
  });

  it('generates eager inherited subpath exports synchronously for remote builds', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
    });
    const pkg = 'react/jsx-runtime';
    const mockShareItem: ShareItem = {
      name: 'react',
      from: '',
      version: '17.0.2',
      shareConfig: {
        singleton: true,
        eager: true,
        strictVersion: false,
        requiredVersion: '^17.0.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('import * as __mfLocalShare from "mock-import-id";');
    expect(generatedCode).not.toContain('initPromise.then');
  });

  it('reads React compiler runtime internals from the compatible React cache key', () => {
    const pkg = 'react/compiler-runtime';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.7',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.7',
      },
      scope: 'default',
    };

    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfGetSharedCacheDescriptor =');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(cache, {"canonical":"default:react","aliases":["react"]})'
    );
    expect(generatedCode).not.toContain("cache?.['react']");
  });

  it('falls back to parsing ESM exports when require() cannot load the shared package', () => {
    const pkg = 'mock-package-esm-only/stores';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['useCounter', 'useLogger']);
    expect(generatedCode).not.toContain('export * from');
  });

  it('keeps valid Unicode named exports when generating shared wrappers', () => {
    const pkg = 'mock-package-unicode';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, ['ångstrom', 'café']);
  });

  it('does not reference prebuild modules when import: false', () => {
    const pkg = 'host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Should not have any static package import statement (no prebuild to import)
    expect(generatedCode).not.toMatch(/import\s+["']host-only-dep["']/);
    // Should not have export * (no local source to re-export from)
    expect(generatedCode).not.toContain('export *');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:host-only-dep","aliases":["host-only-dep"]})'
    );
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports }'
    );
  });

  it('does not reference prebuild modules when import: false in build mode', () => {
    const pkg = 'host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('export *');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:host-only-dep","aliases":["host-only-dep"]})'
    );
    expect(generatedCode).not.toContain('await ');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports }'
    );
  });

  it('generates named re-exports for import: false when package is installed as devDependency', () => {
    // mock-package-with-reserved is resolvable in the test mock setup
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Should NOT reference prebuild modules
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).toContain(
      '__mfReadSharedCache(__mfModuleCache.share, {"canonical":"default:mock-package-with-reserved","aliases":["mock-package-with-reserved"]})'
    );
    // Should have named exports destructured from the runtime-provided module
    expect(generatedCode).toContain('__mf_0 as delete');
    expect(generatedCode).toContain('__mf_1 as get');
    expect(generatedCode).toContain('__mf_2 as request');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports }'
    );
    // A share init() left to its dynamic import is bridged here when reached another way
    expect(generatedCode).toContain(
      'return __mfPromiseState.loadLazyShares(["mock-package-with-reserved"]).then(() => {'
    );
    expect(generatedCode).toContain('was imported before federation bootstrap finished');
  });

  it('binds an import: false share that reaches the cache only after init in serve mode', async () => {
    // A shared subpath imported only by another shared package is not seeded by the dev hostAutoInit:
    // its wrapper misses the cache at init, and has to bind when the share is written later.
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const runnable = generatedCode
      .replace(/^\s*import [^\n]*$/gm, '')
      .replace(/^\s*export \{[^\n]*$/gm, '');
    const previousCache = (globalThis as Record<string, unknown>).__mf_module_cache__;
    delete (globalThis as Record<string, unknown>).__mf_module_cache__;
    try {
      const wrapper = new Function(
        `${runnable}
        return {
          get get() { return __mf_1; },
          get moduleExports() { return exportModule; },
          initResolve: __mfPromiseState.initResolve,
          pending: __mfModuleCache.pendingShareLoads,
          cache: __mfModuleCache.share,
          descriptor: {"canonical":"default:mock-package-with-reserved","aliases":["mock-package-with-reserved"]},
          write: __mfWriteSharedCache,
        };`
      )() as {
        get: unknown;
        moduleExports: unknown;
        initResolve: (value?: unknown) => void;
        pending: Promise<unknown>[];
        cache: Record<string, unknown>;
        descriptor: unknown;
        write: (cache: unknown, descriptor: unknown, value: unknown, owner: string) => void;
      };

      wrapper.initResolve();
      await Promise.allSettled([...wrapper.pending]);
      expect(wrapper.get).toBeUndefined();

      const hostGet = () => 'host';
      const hostModule = { delete: () => 'host', get: hostGet, request: () => 'host' };
      wrapper.write(wrapper.cache, wrapper.descriptor, hostModule, 'host');

      expect(wrapper.get).toBe(hostGet);
      expect(wrapper.moduleExports).toBe(hostModule);
    } finally {
      if (previousCache === undefined)
        delete (globalThis as Record<string, unknown>).__mf_module_cache__;
      else (globalThis as Record<string, unknown>).__mf_module_cache__ = previousCache;
    }
  });

  it('emits only analyzed named exports for a finalized import:false consumer', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(
      pkg,
      mockShareItem,
      'build',
      getNormalizeModuleFederationOptions(),
      undefined,
      {
        kind: 'exports',
        usedExports: ['default', 'get'],
      }
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).toContain('exportModule["get"]');
    expect(generatedCode).toContain('__mf_0 as get');
    expect(generatedCode).not.toContain('exportModule["delete"]');
    expect(generatedCode).not.toContain('exportModule["request"]');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports }'
    );
  });

  it.each([{ kind: 'unknown' as const }, { kind: 'full' as const }])(
    'keeps the complete import:false export surface for $kind analysis',
    (usage) => {
      const pkg = 'mock-package-with-reserved';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: undefined,
        shareConfig: {
          import: false,
          singleton: true,
          strictVersion: false,
          requiredVersion: '*',
        },
        scope: 'default',
      };

      writeLoadShareModule(
        pkg,
        mockShareItem,
        'build',
        getNormalizeModuleFederationOptions(),
        undefined,
        usage
      );

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expect(generatedCode).toContain('exportModule["delete"]');
      expect(generatedCode).toContain('exportModule["get"]');
      expect(generatedCode).toContain('exportModule["request"]');
    }
  );

  it('keeps the complete import:false export surface when analyzed exports are not detected locally', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(
      pkg,
      mockShareItem,
      'build',
      getNormalizeModuleFederationOptions(),
      undefined,
      {
        kind: 'exports',
        usedExports: ['hostOnlyExport'],
      }
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).toContain('exportModule["delete"]');
    expect(generatedCode).toContain('exportModule["get"]');
    expect(generatedCode).toContain('exportModule["request"]');
  });

  it('prefers browser conditional exports when detecting shared ESM named exports', () => {
    const pkg = 'mock-package-browser-conditional';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as clientOnly');
    expect(generatedCode).not.toContain('serverOnly');
  });

  it('uses node conditional exports when detecting shared ESM named exports for SSR', () => {
    const pkg = 'mock-package-browser-conditional';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions(), [
      'node',
      'import',
      'default',
    ]);

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as serverOnly');
    expect(generatedCode).not.toContain('clientOnly');
    expect(generatedCode).not.toContain('workerOnly');
  });

  it('preserves node conditions through bare package star re-exports', () => {
    expect(
      getSharedNamedExports('mock-package-conditional-star-entry', undefined, [
        'node',
        'import',
        'default',
      ])
    ).toEqual(['serverOnly']);
  });

  it('detects named exports re-exported from a CommonJS entry', () => {
    expect(
      getSharedNamedExports('mock-package-cjs-star-entry', undefined, ['node', 'import', 'default'])
    ).toEqual(['fromCommonJs']);
  });

  it('keeps a barrel complete when a CommonJS re-export has no runtime exports', () => {
    expect(
      getSharedNamedExports('mock-package-empty-cjs-star-entry', undefined, [
        'node',
        'import',
        'default',
      ])
    ).toEqual(['visible']);
  });

  it('detects named exports past a nested template literal interpolation', () => {
    const readFileSyncMock = vi.mocked(readFileSync);
    readFileSyncMock.mockClear();

    expect(getSharedNamedExports('mock-package-nested-template-literal')).toEqual([
      'injectedHtml',
      'answer',
      'guarded',
      'afterGuard',
    ]);
    expect(getSharedNamedExports('mock-package-nested-template-literal')).toEqual([
      'injectedHtml',
      'answer',
      'guarded',
      'afterGuard',
    ]);

    expect(
      readFileSyncMock.mock.calls.filter(([filePath]) =>
        String(filePath).endsWith('/mock-package-nested-template-literal/index.js')
      )
    ).toHaveLength(1);
  });

  it('detects named exports when `export` appears as a method name', () => {
    expect(getSharedNamedExports('mock-package-export-method-call')).toEqual(['toJwk']);
  });

  it('detects named exports when `export` is part of an identifier', () => {
    expect(getSharedNamedExports('mock-package-export-in-identifiers')).toEqual([
      'NumberFormatter',
    ]);
  });

  it.each(['unicode-prefix', 'unicode-suffix', 'private-field'])(
    'detects named exports when `export` touches a non-ASCII or private name (%s)',
    (name) => {
      expect(getSharedNamedExports(`mock-package-export-${name}`)).toEqual(['a']);
    }
  );

  it('detects named exports when a member named `export` is assigned', () => {
    expect(getSharedNamedExports('mock-package-export-member-assignment')).toEqual([
      'answer',
      'Action',
    ]);
  });

  it('uses worker conditional exports for webworker SSR', () => {
    const pkg = 'mock-package-browser-conditional';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions(), [
      'worker',
      'browser',
      'import',
      'default',
    ]);

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as workerOnly');
    expect(generatedCode).not.toContain('serverOnly');
  });

  it('preserves react-server conditions when refreshing tree-shaken shares', () => {
    const options = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        react: {
          singleton: true,
          treeShaking: { mode: 'runtime-infer', usedExports: ['useState'] },
        },
      },
    });
    const shareItem = options.shared.react;

    writePreBuildLibPath('react', shareItem, options);
    writeSyncSpy.mockClear();
    refreshTreeShakingModules(options, 'serve', ['react-server']);

    const generatedCode = writeSyncSpy.mock.calls.map(([code]) => code).join('\n');
    expect(generatedCode).toContain('__mf_module_cache_react_server__');
    expect(generatedCode).not.toContain('const __mfCacheGlobalKey = "__mf_module_cache__"');
  });

  it.each([
    ['production', true, 'productionOnly'],
    ['development', false, 'developmentOnly'],
  ])(
    'inspects the %s mode entry after expanding Vite development|production',
    (_mode, isProduction, expectedExport) => {
      const exportConditions = getSharedExportConditions({
        environmentConditions: ['module', 'node', 'development|production'],
        isProduction,
        isSsr: true,
      });

      expect(
        getSharedNamedExports('mock-package-mode-conditional', undefined, exportConditions)
      ).toEqual([expectedExport]);
    }
  );

  it('uses the same export conditions for shareConfig.import package sources', () => {
    const pkg = 'conditional-package-alias';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: 'mock-package-browser-conditional',
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions(), [
      'node',
      'import',
      'default',
    ]);

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as serverOnly');
    expect(generatedCode).not.toContain('clientOnly');
  });

  it('uses the Vite import entry when the require condition has a different shape', () => {
    const pkg = 'mock-package-dual-shape';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as browserNamed');
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('uses CommonJS runtime keys instead of comment-like ESM syntax', () => {
    const pkg = 'mock-package-cjs-comment';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as real');
    expect(generatedCode).not.toContain('phantom');
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('detects ESM named exports when browser code contains an internal .exports assignment', () => {
    const pkg = 'mock-package-browser-esm-internal-cjs';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as namedValue');
    expect(mfWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('not installed locally'));
  });

  it.each([
    [
      'module.exports via a function parameter named module',
      '/repo/packages/esm-local-module-param.js',
    ],
    ['exports via a function parameter named exports', '/repo/packages/esm-local-exports-param.js'],
    [
      'rspack runtime module/exports locals and an export list',
      '/repo/packages/esm-rspack-bundle.js',
    ],
    [
      'a plain ESM named export with no CommonJS lookalikes',
      '/repo/packages/esm-plain-named-export.js',
    ],
  ])(
    'keeps shared-instance named exports for ESM entries that contain %s',
    (_label, importPath) => {
      const pkg = 'mock-package-with-reserved';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: {
          import: importPath,
          singleton: true,
          strictVersion: false,
          requiredVersion: '^1.0.0',
        },
        scope: 'default',
      };

      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

      expectLiveSingletonProxy(generatedCode, pkg, ['namedValue']);
      expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
      expect(generatedCode).not.toContain('let current = __mfLocalShare;');
    }
  );

  it.each([
    ['a plain module.exports assignment', '/repo/packages/cjs-module-exports.js', ['namedValue']],
    [
      'dynamic import() and import/export members or keys',
      '/repo/packages/cjs-esm-keyword-lookalikes.js',
      ['namedValue', 'loadLater'],
    ],
    [
      'class fields named import and export',
      '/repo/packages/cjs-class-field-keywords.js',
      ['namedValue'],
    ],
    ['a top-level $export binding', '/repo/packages/cjs-dollar-export-binding.js', ['namedValue']],
  ])('still reads runtime keys for CommonJS entries with %s', (_label, importPath, names) => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: importPath,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expectLiveSingletonProxy(generatedCode, pkg, names);
    expect(generatedCode).not.toContain(`export * from ${JSON.stringify(importPath)}`);
  });

  it('prefers browser conditional exports for project-resolved import paths', () => {
    expect(getProjectResolvedImportPath('mock-package-browser-conditional')).toBe(
      '/repo/apps/remote/node_modules/mock-package-browser-conditional/dist/browser.js'
    );
  });

  it('uses parent-root cwd when resolving workspace ESM entries', () => {
    expect(getConcreteSharedImportSource('workspace-parent-dual-format')).toBe(
      '/repo/packages/workspace-parent-dual-format/dist/index.js'
    );
  });

  it('resolves workspace entries with the configured resolve conditions', () => {
    const defaultConditions = ['browser', 'import', 'module', 'default'];
    expect(getLocalProviderImportPath('workspace-source-condition')).toBe(
      '/repo/packages/workspace-source-condition/dist/index.js'
    );
    setWorkspaceEntryConditions(['my-source', ...defaultConditions]);
    try {
      expect(getLocalProviderImportPath('workspace-source-condition')).toBe(
        '/repo/packages/workspace-source-condition/src/index.ts'
      );
    } finally {
      setWorkspaceEntryConditions(defaultConditions);
    }
  });

  it('memoizes by package and root and supports lifecycle invalidation', () => {
    const pkg = 'memoized-shared-package';

    expect(getConcreteSharedImportSource(pkg)).toBeUndefined();
    expect(getConcreteSharedImportSource(pkg)).toBeUndefined();
    expect(createRequireSpy).toHaveBeenCalledTimes(1);

    resetConcreteSharedImportSourceCache();
    expect(getConcreteSharedImportSource(pkg)).toBeUndefined();
    expect(createRequireSpy).toHaveBeenCalledTimes(2);

    packageDetectionCwdMock.mockReturnValue('/repo/apps/other');
    expect(getConcreteSharedImportSource(pkg)).toBeUndefined();
    expect(createRequireSpy).toHaveBeenCalledTimes(3);
  });

  it('uses project require resolution for package subpath import paths', () => {
    expect(getProjectResolvedImportPath('mock-package-subpath/feature')).toBe(
      '/repo/apps/remote/node_modules/mock-package-subpath/dist/require-feature.js'
    );
  });

  it('falls back to project require resolution when package metadata is unavailable', () => {
    expect(getProjectResolvedImportPath('plain-project-only')).toBe('/resolved/plain-project-only');
  });

  it('returns undefined when project require resolution fails', () => {
    expect(getProjectResolvedImportPath('missing-project-only')).toBeUndefined();
  });

  it('falls back to default-only export for import: false when package is not installed', () => {
    // host-only-dep is NOT resolvable in the test mock setup
    const pkg = 'host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    mfWarnSpy.mockClear();
    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    expect(writeSyncSpy).toHaveBeenCalled();
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // No named export destructuring — package not installed, can't detect exports
    expect(generatedCode).not.toMatch(/const\s*\{.*__mf_\d+/);
    expect(generatedCode).not.toContain('__mf_0 as');
    // Only default export, plus the live namespace binding consumers read named
    // imports from. A `const __moduleExports = exportModule` snapshot would stay
    // undefined when the chunk evaluates before the host share arrives (#1341).
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports }'
    );
    // Should warn about missing named exports in ESM build
    expect(mfWarnSpy).toHaveBeenCalledWith(expect.stringContaining('not installed locally'));
    expect(mfWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Install it as a devDependency')
    );
  });

  it('warns once when rewriting a missing import: false dependency', () => {
    const pkg = 'host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());
    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
  });

  it('warns by default for a missing import: false dependency', () => {
    const options = normalizeModuleFederationOptions({
      name: 'default-warning',
      shared: {
        'host-only-dep': {
          import: false,
          singleton: true,
        },
      },
    });

    writeLoadShareModule('host-only-dep', options.shared['host-only-dep'], 'serve', options);

    expect(options.shared['host-only-dep'].shareConfig.suppressMissingImportWarning).toBeFalsy();
    expect(mfWarnSpy).toHaveBeenCalledTimes(1);
  });

  it('suppresses missing import: false dependency warnings when configured', () => {
    const options = normalizeModuleFederationOptions({
      name: 'suppressed-warning',
      shared: {
        'host-only-dep': {
          import: false,
          singleton: true,
          suppressMissingImportWarning: true,
        },
      },
    });

    writeLoadShareModule('host-only-dep', options.shared['host-only-dep'], 'serve', options);

    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('auto-detects workspace package entry when the shared dep is not directly resolvable', () => {
    const pkg = 'transitive-pkg';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/pkg-b/dist/index.js";'
    );
    expect(generatedCode).toContain('export * from "/repo/packages/pkg-b/dist/index.js"');
    expect(generatedCode).not.toContain('import "mock-import-id";');
  });

  it('detects runtime exports from export { type X, Y } syntax', () => {
    const pkg = 'mock-package-typeonly';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 = exportModule["SharedCounter2"];');
    expect(generatedCode).toContain('export { __mf_0 as SharedCounter2 };');
    expect(generatedCode).not.toContain('as type');
    expect(mfWarnSpy).not.toHaveBeenCalled();
  });

  it('preserves legitimate runtime exports named type', () => {
    const pkg = 'mock-package-runtime-type';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 = exportModule["type"];');
    expect(generatedCode).toContain('__mf_1 = exportModule["other"];');
    expect(generatedCode).toContain('export { __mf_0 as type, __mf_1 as other };');
  });

  it('preserves legitimate bare re-exports named type', () => {
    const pkg = 'mock-package-reexport-type';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 = exportModule["type"];');
    expect(generatedCode).toContain('__mf_1 = exportModule["other"];');
    expect(generatedCode).toContain('export { __mf_0 as type, __mf_1 as other };');
  });

  it('detects generator function exports via regex fallback, including function* spacing variations', () => {
    const pkg = 'mock-package-generator-export';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 = exportModule["loader"];');
    expect(generatedCode).toContain('export { __mf_0 as loader };');
  });

  it('detects enum and destructuring exports via regex fallback', () => {
    const pkg = 'mock-package-enum-destructure';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // `export enum Color` is a runtime value and must be re-exported.
    expect(generatedCode).toContain('exportModule["Color"]');
    expect(generatedCode).toContain('as Color');
    expect(generatedCode).toContain('exportModule["Base"]');
    expect(generatedCode).toContain('as Base');
    expect(generatedCode).toContain('exportModule["Direction"]');
    expect(generatedCode).toContain('as Direction');
    expect(generatedCode).toContain('exportModule["LegacyModule"]');
    expect(generatedCode).toContain('as LegacyModule');
    expect(generatedCode).not.toContain('as enum');
    // Destructuring exports (e.g. createSlice actions) keep their bound names.
    expect(generatedCode).toContain('exportModule["createActionAddItem"]');
    expect(generatedCode).toContain('as createActionAddItem');
    expect(generatedCode).toContain('exportModule["createActionRemoveItem"]');
    expect(generatedCode).toContain('as createActionRemoveItem');
    // Rest elements bind a real value and must be re-exported too.
    expect(generatedCode).toContain('exportModule["restActions"]');
    expect(generatedCode).toContain('as restActions');
    // Array destructuring, including its rest element.
    expect(generatedCode).toContain('exportModule["firstItem"]');
    expect(generatedCode).toContain('as firstItem');
    expect(generatedCode).toContain('exportModule["restItems"]');
    expect(generatedCode).toContain('as restItems');
  });

  it('does not emit duplicate side-effect imports for workspace singletons in serve mode', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import "mock-import-id";');
    expect(generatedCode).not.toContain('import("workspace-shared-lib")');
    // React Router's build compiles this wrapper, so the fallback must not depend on DEV (#1621).
    expect(generatedCode).toContain(
      "if (import.meta.env.SSR || typeof __mfLocalShare !== 'undefined') {"
    );
  });

  it('uses sync local fallback in build mode for SSR and lazy init on client', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('if (import.meta.env.SSR) {');
    expect(generatedCode).toContain('__mfNormalizeShareModule(__mfLocalShare)');
    expect(generatedCode).toContain(
      'import("/repo/packages/workspace-shared-lib/src/index.tsx").then((mod) => {'
    );
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
    expect(generatedCode.match(/let exportModule/g)?.length ?? 0).toBe(1);
    expect(generatedCode).toContain('let __mf_default;');
    expect(generatedCode).toContain('const __mfApplyLazyShareExports = (mod) => {');
    expect(generatedCode).toContain('__mf_default = mod.default ?? mod;');
    expect(generatedCode).toContain(
      '__mfSubscribeSharedCache(__mfModuleCache.share, {"canonical":"default:workspace-shared-lib","aliases":["workspace-shared-lib"]}, __mfApplyLazyShareExports);'
    );
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports };'
    );
  });

  it('defers non-singleton workspace fallback without top-level await', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: false,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain(
      'import("/repo/packages/workspace-shared-lib/src/index.tsx").then((mod) => {'
    );
    expect(generatedCode).not.toContain('await ');
  });

  it.each(['default', 'custom'] as const)(
    'defers non-singleton npm fallback in the %s scope',
    (scope) => {
      currentOptions = normalizeModuleFederationOptions({
        name: 'remote',
        exposes: { './App': './src/App.jsx' },
        shareScope: scope,
        shared: { lit: { shareScope: scope, singleton: false } },
      });
      const pkg = 'lit';
      const mockShareItem: ShareItem = {
        name: pkg,
        from: '',
        version: '3.3.2',
        shareConfig: {
          singleton: false,
          strictVersion: false,
          requiredVersion: '^3.3.2',
        },
        scope,
      };

      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expect(generatedCode).not.toContain('import * as __mfLocalShare');
      expect(generatedCode).toContain('initPromise.then');
      expect(generatedCode).toContain('import("mock-import-id").then((mod) => {');
      expect(generatedCode).not.toContain('await ');
    }
  );

  it('defers default-scope singleton fallback in remote builds', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
      shared: { lit: { singleton: true } },
    });
    const pkg = 'lit';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain('import("mock-import-id").then((mod) => {');
    expect(generatedCode).not.toContain('await ');
  });

  it('defers singleton fallback in remote builds that also consume remotes', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
      remotes: { sub: { type: 'module', name: 'sub', entry: '/sub/remoteEntry.js' } },
      shared: { lit: { singleton: true } },
    });
    const pkg = 'lit';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain('import("mock-import-id").then((mod) => {');
    expect(generatedCode).not.toContain('await ');
  });

  it('uses eager fallback for peer-consumed singletons in remote builds', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: { './App': './src/App.jsx' },
      shared: {
        react: { singleton: true },
        'runtime-consumer': { singleton: true },
      },
    });
    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.4',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).toContain('import * as __mfLocalShare from "mock-import-id";');
    expect(generatedCode).toContain('__mfApplySharedDefaultExport(exportModule);');
    expect(generatedCode).not.toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
  });

  it('prepends workspace singleton static import for SSR build loads only', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());
    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    const ssrCode = prependWorkspaceSingletonSsrImport(generatedCode);
    expect(ssrCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/workspace-shared-lib/src/index.tsx";'
    );
    expect(prependWorkspaceSingletonSsrImport(ssrCode)).toBe(ssrCode);

    const duplicateImport = `${ssrCode}\nimport * as __mfLocalShare from "/repo/packages/workspace-shared-lib/src/index.tsx";`;
    const deduped = prependWorkspaceSingletonSsrImport(duplicateImport);
    expect(deduped.match(/import \* as __mfLocalShare/g)).toHaveLength(1);
  });

  it('detects symlinked ESM-only workspace singleton fallbacks without eager prebuild imports', () => {
    const pkg = 'workspace-esm-symlink';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('if (import.meta.env.SSR) {');
    expect(generatedCode).toContain('__mfNormalizeShareModule(__mfLocalShare)');
    expect(generatedCode).not.toContain('export * from');
    expect(generatedCode).toContain(
      'import("/repo/apps/remote/node_modules/workspace-esm-symlink/src/index.ts").then((mod) => {'
    );
    expect(generatedCode).not.toContain('await ');
  });

  it('emits live local re-exports for cyclic workspace singletons in build mode', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        'workspace-cycle-a': { singleton: true },
        'workspace-cycle-b': { singleton: true },
      },
    });
    const pkg = 'workspace-cycle-a';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/workspace-cycle-a/src/index.ts";'
    );
    expect(generatedCode).toContain('export { __mf_default as default };');
    expect(generatedCode).toContain('let __mf_default;');
    expect(generatedCode).toContain('const __mfApplyEagerShareExports = (mod) => {');
    expect(generatedCode).toContain('__mf_default = mod.default ?? mod;');
    expect(generatedCode).toContain(
      '__mfSubscribeSharedCache(__mfModuleCache.share, {"canonical":"default:workspace-cycle-a","aliases":["workspace-cycle-a"]}, __mfApplyEagerShareExports);'
    );
    expect(generatedCode).toContain('__mfApplyEagerShareExportsWhenReady(exportModule);');
    expect(generatedCode).not.toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
    expect(generatedCode).toContain('Promise.resolve().then');
  });

  it('emits eager local re-exports for acyclic workspace singletons consumed by a peer', () => {
    // Reproduces issue #823: an acyclic (DAG) shared-singleton graph where
    // `workspace-producer` is shared together with one of its subpath exports and
    // is depended on by a peer shared singleton (`workspace-consumer`). The peer
    // reads the producer's bindings at module-evaluation time, so the producer must
    // assign its exports synchronously. Before the fix only cyclic graphs triggered
    // the eager path, leaving this case lazy and crashing at startup with
    // "Cannot read properties of undefined".
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        'workspace-producer': { singleton: true },
        'workspace-producer/extra': { singleton: true },
        'workspace-consumer': { singleton: true },
      },
    });
    const pkg = 'workspace-producer';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/workspace-producer/src/index.ts";'
    );
    expect(generatedCode.match(/import \* as __mfLocalShare/g)).toHaveLength(1);
    expect(generatedCode).toContain('export { __mf_default as default };');
    expect(generatedCode).toContain('let __mf_default;');
    expect(generatedCode).toContain('let __mf_0;');
    expect(generatedCode).toContain('let __mf_1;');
    expect(generatedCode).toContain('const __mfApplyEagerShareExports = (mod) => {');
    expect(generatedCode).toContain('__mf_0 = mod["useProducer"];');
    expect(generatedCode).toContain('__mf_1 = mod["createProducer"];');
    expect(generatedCode).toContain('__mf_default = mod.default ?? mod;');
    expect(generatedCode).toContain(
      '__mfSubscribeSharedCache(__mfModuleCache.share, {"canonical":"default:workspace-producer","aliases":["workspace-producer"]}, __mfApplyEagerShareExports);'
    );
    expect(generatedCode).toContain('__mfApplyEagerShareExportsWhenReady(exportModule);');
    expect(generatedCode).toContain('export { __mf_0 as useProducer, __mf_1 as createProducer };');
    expect(generatedCode).not.toContain('export { useProducer, createProducer } from');
    expect(generatedCode).not.toContain('initPromise.then');
    expect(generatedCode).toContain('Promise.resolve().then');
  });

  it('leaves eager exports unassigned while the local fallback is still evaluating and applies them afterwards', async () => {
    // A merged chunk can place the eager wrapper above its own fallback body (a package-level cycle
    // through an unshared workspace importer): `__mfLocalShare` is still undefined when the wrapper
    // evaluates. The wrapper must not throw there; the deferred cache write applies the exports once
    // the fallback has initialized, and a host-provided copy still replaces them through the cache.
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        'workspace-producer': { singleton: true },
        'workspace-producer/extra': { singleton: true },
        'workspace-consumer': { singleton: true },
      },
    });
    const mockShareItem: ShareItem = {
      name: 'workspace-producer',
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(
      'workspace-producer',
      mockShareItem,
      'build',
      getNormalizeModuleFederationOptions()
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const runnable = generatedCode
      .replace(/^\s*import \* as __mfLocalShare from .*;$/m, 'var __mfLocalShare;')
      .replace(/^\s*export \{[^\n]*$/gm, '');
    const previousCache = (globalThis as Record<string, unknown>).__mf_module_cache__;
    delete (globalThis as Record<string, unknown>).__mf_module_cache__;
    try {
      const wrapper = new Function(
        `${runnable}
        return {
          set local(value) { __mfLocalShare = value; },
          get useProducer() { return __mf_0; },
          get default() { return __mf_default; },
          cache: __mfModuleCache.share,
          descriptor: __mfGetSharedCacheDescriptor("workspace-producer", true, "1.0.0", "default"),
          write: __mfWriteSharedCache,
        };`
      )() as {
        local: unknown;
        useProducer: unknown;
        default: unknown;
        cache: Record<string, unknown>;
        descriptor: unknown;
        write: (cache: unknown, descriptor: unknown, value: unknown, owner: string) => void;
      };

      // Evaluated above its fallback: nothing assigned yet, and no TypeError from reading `undefined`.
      expect(wrapper.useProducer).toBeUndefined();

      const localProducer = () => 'local';
      const localNamespace = Object.freeze(
        Object.assign(Object.create(null), {
          useProducer: localProducer,
          createProducer: () => 'local',
        })
      );
      wrapper.local = localNamespace;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(wrapper.useProducer).toBe(localProducer);
      expect(wrapper.cache['default:workspace-producer']).toMatchObject({
        useProducer: localProducer,
      });

      const hostProducer = () => 'host';
      wrapper.write(
        wrapper.cache,
        wrapper.descriptor,
        { useProducer: hostProducer, createProducer: () => 'host' },
        'host'
      );
      expect(wrapper.useProducer).toBe(hostProducer);
    } finally {
      if (previousCache === undefined)
        delete (globalThis as Record<string, unknown>).__mf_module_cache__;
      else (globalThis as Record<string, unknown>).__mf_module_cache__ = previousCache;
    }
  });

  it('does not publish an uninitialized local fallback from the deferred cache write', async () => {
    // With top-level await in the merged chunk the deferred write can run before the fallback body has
    // evaluated: writing `undefined` would fan out to every subscriber. The write is skipped and the
    // seed step of `init()` (or a host copy) publishes the share later.
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        'workspace-producer': { singleton: true },
        'workspace-producer/extra': { singleton: true },
        'workspace-consumer': { singleton: true },
      },
    });
    const mockShareItem: ShareItem = {
      name: 'workspace-producer',
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(
      'workspace-producer',
      mockShareItem,
      'build',
      getNormalizeModuleFederationOptions()
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const runnable = generatedCode
      .replace(/^\s*import \* as __mfLocalShare from .*;$/m, 'var __mfLocalShare;')
      .replace(/^\s*export \{[^\n]*$/gm, '');
    const previousCache = (globalThis as Record<string, unknown>).__mf_module_cache__;
    delete (globalThis as Record<string, unknown>).__mf_module_cache__;
    try {
      const wrapper = new Function(
        `${runnable}
        return {
          set local(value) { __mfLocalShare = value; },
          get useProducer() { return __mf_0; },
          cache: __mfModuleCache.share,
          descriptor: __mfGetSharedCacheDescriptor("workspace-producer", true, "1.0.0", "default"),
          write: __mfWriteSharedCache,
        };`
      )() as {
        local: unknown;
        useProducer: unknown;
        cache: Record<string, unknown>;
        descriptor: unknown;
        write: (cache: unknown, descriptor: unknown, value: unknown, owner: string) => void;
      };

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(wrapper.useProducer).toBeUndefined();
      expect('default:workspace-producer' in wrapper.cache).toBe(false);

      const seededProducer = () => 'seeded';
      const seededNamespace = { useProducer: seededProducer, createProducer: () => 'seeded' };
      wrapper.local = seededNamespace;
      wrapper.write(wrapper.cache, wrapper.descriptor, seededNamespace, 'host');
      expect(wrapper.useProducer).toBe(seededProducer);
    } finally {
      if (previousCache === undefined)
        delete (globalThis as Record<string, unknown>).__mf_module_cache__;
      else (globalThis as Record<string, unknown>).__mf_module_cache__ = previousCache;
    }
  });

  it('emits eager local exports for an explicitly eager leaf workspace singleton', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      shared: {
        'workspace-producer': { singleton: true, eager: true },
      },
    });
    const pkg = 'workspace-producer';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        eager: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "/repo/packages/workspace-producer/src/index.ts";'
    );
    expect(generatedCode).toContain('const __mfApplyEagerShareExports = (mod) => {');
    expect(generatedCode).toContain('__mfApplyEagerShareExportsWhenReady(exportModule);');
    expect(generatedCode).not.toContain('initPromise.then');
    // The eager export block declares `exportModule` itself; the module body must not declare it again.
    expect(generatedCode.match(/\blet exportModule\b/g)).toHaveLength(1);
    expect(() => parseAst(generatedCode)).not.toThrow();
  });

  it('does not treat parent package.json name mismatches as workspace package matches', () => {
    const pkg = 'workspace-name-mismatch';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('import * as __mfLocalShare from "mock-import-id";');
    expect(generatedCode).toContain('exportModule = __mfNormalizeShareModule(__mfLocalShare);');
    expect(generatedCode).not.toContain(
      'import("/repo/packages/workspace-name-mismatch/src/index.ts").then((mod) => {'
    );
  });

  it('does not emit duplicate side-effect imports for parent-root workspace packages in serve mode', () => {
    const pkg = 'transitive-pkg';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import "/repo/packages/pkg-b/dist/index.js";');
    expect(generatedCode).not.toContain('import("transitive-pkg")');
  });

  it('generates ESM loadShare wrappers for lit subpath shares in serve mode', () => {
    const pkg = 'lit/directives/class-map.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfCacheGlobalKey =');
    expect(generatedCode).toContain(
      'import * as __mfLocalShare from "lit/directives/class-map.js";'
    );
    expectLiveSingletonProxy(generatedCode, pkg, ['useCounter', 'useLogger']);
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('import("lit/directives/class-map.js")');
    expect(generatedCode).not.toContain('const {initPromise} = require(');
    expect(generatedCode).not.toContain('await ');
  });

  it('generates ESM loadShare wrappers for lit root share in serve mode', () => {
    const pkg = 'lit';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('const __mfCacheGlobalKey =');
    expect(generatedCode).toContain('import * as __mfLocalShare from "lit";');
    expectLiveSingletonProxy(generatedCode, pkg, ['useCounter', 'useLogger']);
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('import("lit")');
    expect(generatedCode).not.toContain('const {initPromise} = require(');
    expect(generatedCode).not.toContain('await ');
  });

  it('supports SSR and deferred client fallbacks for remote-only bare package singletons', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: {
        './App': './src/App.jsx',
      },
      shared: {
        'lit/': {
          singleton: true,
        },
      },
    });
    const pkg = 'lit';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare from "lit";');
    expect(generatedCode).toContain('if (import.meta.env.SSR');
    expect(generatedCode).toContain('import("lit").then((mod) => {');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports };'
    );
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('await ');
  });

  it('supports SSR and deferred client fallbacks without subpath sharing', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: {
        './App': './src/App.jsx',
      },
      shared: {
        lit: {
          singleton: true,
        },
      },
    });
    const pkg = 'lit';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare from "lit";');
    expect(generatedCode).toContain('if (import.meta.env.SSR');
    expect(generatedCode).toContain('import("lit").then((mod) => {');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports };'
    );
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('await ');
  });

  it('uses eager fallback for entry-injected remote singleton deps consumed by peer singletons', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      hostInitInjectLocation: 'entry',
      exposes: {
        './App': './src/App.jsx',
      },
      shared: {
        react: {
          singleton: true,
        },
        'react-dom': {
          singleton: true,
        },
      },
    });
    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.4',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('import * as __mfLocalShare from "/resolved/react";');
    expect(generatedCode).toContain('__mfWriteSharedCache');
    expect(generatedCode).toContain('export { __mf_default as default };');
    expect(generatedCode).not.toContain('import("react").then((mod) => {');
    expect(generatedCode).not.toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
  });

  it('uses eager fallback for entry-injected remote singleton builds', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      hostInitInjectLocation: 'entry',
      exposes: { './App': './src/App.jsx' },
      shared: { react: { singleton: true } },
    });
    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.4',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).toContain('import * as __mfLocalShare from "/resolved/react";');
    expect(generatedCode).not.toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
  });

  it('defers entry-injected react-dom/client fallbacks to avoid duplicate renderers', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      hostInitInjectLocation: 'entry',
      exposes: { './App': './src/App.jsx' },
      shared: { 'react-dom/client': { singleton: true } },
    });
    const pkg = 'react-dom/client';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.8',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain('Promise.race([');
    expect(generatedCode).toContain('import("/resolved/react-dom/client").then((mod) => {');
    expect(generatedCode).not.toContain('await ');
    // No synchronous fallback branch at all, so the server build resolves it the same way.
    expect(generatedCode).not.toContain('import.meta.env.SSR');
    expect(generatedCode).not.toContain('&& false');
    expect(prependWorkspaceSingletonSsrImport(generatedCode)).toBe(generatedCode);
  });

  it('defers react-dom/client fallbacks in built entry-injected hosts', () => {
    const shareItem: ShareItem = {
      name: 'react-dom/client',
      from: '',
      version: '19.2.0',
      shareConfig: { singleton: true, strictVersion: false, requiredVersion: '^19.0.0' },
      scope: 'default',
    };
    const hostOptions = (hostInitInjectLocation: 'entry' | 'html') =>
      (currentOptions = normalizeModuleFederationOptions({
        name: 'host',
        hostInitInjectLocation,
        remotes: { remote: 'remote@http://localhost:5001/remoteEntry.js' },
        shared: { 'react-dom/client': { singleton: true } },
      }));

    // Another host on the page may seed a different React; evaluating this unused
    // renderer would then throw React's version check (#527).
    writeLoadShareModule('react-dom/client', shareItem, 'build', hostOptions('entry'));
    const deferred = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(deferred).not.toContain('import * as __mfLocalShare');
    expect(deferred).toContain('import("/resolved/react-dom/client").then((mod) => {');

    writeLoadShareModule('react-dom/client', shareItem, 'build', hostOptions('html'));
    expect(writeSyncSpy.mock.calls.at(-1)?.[0]).toContain('import * as __mfLocalShare');
  });

  it('defers react-dom/client fallbacks in dev remotes that have their own remotes', () => {
    // Regression (#1646): the static local renderer was evaluated against the
    // host's react and failed React's version check.
    const shareItem: ShareItem = {
      name: 'react-dom/client',
      from: '',
      version: '19.2.0',
      shareConfig: { singleton: true, strictVersion: false, requiredVersion: '^19.0.0' },
      scope: 'default',
    };
    const options = (exposes?: Record<string, string>) =>
      (currentOptions = normalizeModuleFederationOptions({
        name: 'app1',
        exposes,
        remotes: { remote: 'remote@http://localhost:5001/remoteEntry.js' },
        shared: { 'react-dom/client': { singleton: true } },
      }));

    writeLoadShareModule('react-dom/client', shareItem, 'serve', options({ './A': './src/A' }));
    expect(writeSyncSpy.mock.calls.at(-1)?.[0]).not.toContain('import * as __mfLocalShare');

    writeLoadShareModule('react-dom/client', shareItem, 'serve', options());
    expect(writeSyncSpy.mock.calls.at(-1)?.[0]).toContain('import * as __mfLocalShare');
  });

  it.each(['loaded-first', 'version-first'] as const)(
    'defers singleton fallbacks in dev remotes that have their own remotes (%s)',
    (shareStrategy) => {
      const write = (pkg: string, exposes?: Record<string, string>) => {
        const shareItem: ShareItem = {
          name: pkg,
          from: '',
          version: '3.5.0',
          shareConfig: { singleton: true, strictVersion: false, requiredVersion: '^3.0.0' },
          scope: 'default',
        };
        writeLoadShareModule(
          pkg,
          shareItem,
          'serve',
          normalizeModuleFederationOptions({
            name: 'app1',
            exposes,
            remotes: { remote: 'remote@http://localhost:5001/remoteEntry.js' },
            shared: { [pkg]: { singleton: true } },
            shareStrategy,
          })
        );
        return writeSyncSpy.mock.calls.at(-1)?.[0];
      };

      expect(write('vue', { './A': './src/A' })).not.toContain('import * as __mfLocalShare');
      // React keeps the synchronous wrapper that carries the mixed-mode guard.
      expect(write('react', { './A': './src/A' })).toContain('import * as __mfLocalShare');
      if (shareStrategy === 'loaded-first') {
        // A pure host is the provider, so its local copy is the one in use.
        expect(write('vue')).toContain('import * as __mfLocalShare');
      }
    }
  );

  it('keeps the static react-dom/client fallback in vinext entry-injected hosts', () => {
    // vinext's browser bootstrap calls hydrateRoot before a deferred import binds.
    hasPackageDependencyMock.mockImplementation((pkg) => pkg === 'vinext');
    try {
      const shareItem: ShareItem = {
        name: 'react-dom/client',
        from: '',
        version: '19.2.0',
        shareConfig: { singleton: true, strictVersion: false, requiredVersion: '^19.0.0' },
        scope: 'default',
      };
      writeLoadShareModule(
        'react-dom/client',
        shareItem,
        'build',
        (currentOptions = normalizeModuleFederationOptions({
          name: 'host',
          hostInitInjectLocation: 'entry',
          remotes: { remote: 'remote@http://localhost:5001/remoteEntry.js' },
          shared: { 'react-dom/client': { singleton: true } },
        }))
      );
      const code = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expect(code).toContain('import * as __mfLocalShare');
      expect(code).not.toContain('import("/resolved/react-dom/client").then((mod) => {');
    } finally {
      hasPackageDependencyMock.mockImplementation(() => false);
    }
  });

  function entryInjectedCode(
    pkg: string,
    shared: Record<string, { singleton: boolean; eager?: boolean }> = {
      [pkg]: { singleton: true },
    }
  ) {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      hostInitInjectLocation: 'entry',
      exposes: { './App': './src/App.jsx' },
      shared,
    });
    writeLoadShareModule(
      pkg,
      {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: {
          singleton: true,
          requiredVersion: '*',
          ...(shared[pkg]?.eager && { eager: true }),
        },
        scope: 'default',
      },
      'build',
      getNormalizeModuleFederationOptions()
    );
    return writeSyncSpy.mock.calls.at(-1)?.[0] as string;
  }

  it.each(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react/compiler-runtime'])(
    'keeps entry-injected React core share %s synchronous',
    (pkg) => {
      const code = entryInjectedCode(pkg);
      expect(code).toContain('import * as __mfLocalShare from');
      expect(code).not.toContain('Promise.race([');
      expect(code).not.toContain('await ');
    }
  );

  it.each(['react-router', 'vue', 'vue-router', 'lit'])(
    'defers entry-injected singleton %s on the client and keeps an SSR local fallback',
    (pkg) => {
      const code = entryInjectedCode(pkg);
      expect(code).not.toContain('import * as __mfLocalShare');
      expect(code).toContain('Promise.race([');
      expect(code).toContain(
        `import("${pkg === 'lit' ? 'mock-import-id' : `/resolved/${pkg}`}").then((mod) => {`
      );
      expect(code).toContain('if (import.meta.env.SSR)');
      expect(code).toContain('__mfNormalizeShareModule(__mfLocalShare)');
      expect(code).not.toContain('await ');
    }
  );

  it('prepends the local payload for deferred entry-injected SSR wrappers', () => {
    const code = entryInjectedCode('vue');
    expect(code).not.toContain('import * as __mfLocalShare');
    const ssrCode = prependWorkspaceSingletonSsrImport(code);
    expect(ssrCode).toContain('import * as __mfLocalShare from "/resolved/vue";');
    expect(ssrCode).toContain('if (import.meta.env.SSR)');
    expect(ssrCode).toContain('Promise.race([');
    expect(prependWorkspaceSingletonSsrImport(ssrCode)).toBe(ssrCode);
  });

  it('keeps a singleton on the remote entry static graph synchronous', () => {
    const code = entryInjectedCode('vue', {
      vue: { singleton: true },
      'static-entry-consumer': { singleton: true },
    });
    expect(code).toContain('import * as __mfLocalShare from "/resolved/vue";');
    expect(code).not.toContain('Promise.race([');
  });

  it('keeps an entry dependency synchronous when an unshared runtime bridge reads it', () => {
    const code = entryInjectedCode('vue', {
      vue: { singleton: true },
      'transitive-entry-consumer': { singleton: true },
    });
    expect(code).toContain('import * as __mfLocalShare from "/resolved/vue";');
    expect(code).not.toContain('Promise.race([');
  });

  it('walks a large unshared dependency graph once, where its dependents install it (#1565)', () => {
    // Each layer depends on every package of the next one: 3^8 paths, 24 packages.
    const width = 3;
    const depth = 8;
    const layer = (i: number) => Array.from({ length: width }, (_, j) => `tool-${i}-${j}`);
    let dependencyReads = 0;
    const manifest = (name: string, dependencies: string[]) => ({
      path: `/repo/node_modules/${name}/package.json`,
      dir: `/repo/node_modules/${name}`,
      packageJson: {
        name,
        get dependencies() {
          dependencyReads++;
          return Object.fromEntries(dependencies.map((dependency) => [dependency, '*']));
        },
      },
    });
    const graph = new Map([
      ['tooling-1565', manifest('tooling-1565', ['@module-federation/runtime', ...layer(0)])],
      ...Array.from({ length: depth }, (_, i) =>
        layer(i).map((name) => [name, manifest(name, i + 1 < depth ? layer(i + 1) : [])] as const)
      ).flat(),
    ]);
    const installedPackageJson = vi.mocked(getInstalledPackageJson);
    const original = installedPackageJson.getMockImplementation()!;
    installedPackageJson.mockImplementation((pkg, opts) => graph.get(pkg) ?? original(pkg, opts));
    installedPackageJson.mockClear();
    try {
      const code = entryInjectedCode('vue', {
        vue: { singleton: true },
        pinia: { singleton: true },
        'tooling-1565': { singleton: true },
      });
      expect(code).toContain('Promise.race([');
      const firstKeyReads = dependencyReads;
      // Another share key of the same options reuses the walked graph.
      writeLoadShareModule(
        'pinia',
        {
          name: 'pinia',
          from: '',
          version: '1.0.0',
          shareConfig: { singleton: true, requiredVersion: '*' },
          scope: 'default',
        },
        'build',
        getNormalizeModuleFederationOptions()
      );
      expect(dependencyReads).toBe(firstKeyReads);
      // Resolving unshared packages from the project root falls back to a
      // whole-graph search per name and warns about packages nobody shares.
      // Calls without options are the mocked findPackageFrom delegating here.
      const rootLookups = installedPackageJson.mock.calls.filter(
        ([pkg, opts]) => opts && pkg.startsWith('tool-')
      );
      expect(rootLookups).toEqual([]);
      expect(dependencyReads).toBeLessThanOrEqual(2 * (width * depth + 1));
    } finally {
      installedPackageJson.mockImplementation(original);
    }
  });

  it('finds an unshared runtime bridge the app installs but its dependent does not (#1565)', () => {
    // peer-consumer -> (peer) bridge -> federation runtime, with bridge linked
    // only into the app's node_modules.
    const graph = new Map([
      [
        'peer-consumer-1565',
        {
          path: '/repo/packages/peer-consumer-1565/package.json',
          dir: '/repo/packages/peer-consumer-1565',
          packageJson: {
            name: 'peer-consumer-1565',
            dependencies: { vue: '^3.5.0' },
            peerDependencies: { 'bridge-1565': '*' },
          },
        },
      ],
    ]);
    const bridge = {
      path: '/repo/apps/remote/node_modules/bridge-1565/package.json',
      dir: '/repo/apps/remote/node_modules/bridge-1565',
      packageJson: {
        name: 'bridge-1565',
        dependencies: { '@module-federation/runtime': '^2.9.7' },
      },
    };
    const installedPackageJson = vi.mocked(getInstalledPackageJson);
    const original = installedPackageJson.getMockImplementation()!;
    installedPackageJson.mockImplementation((pkg, opts) => graph.get(pkg) ?? original(pkg, opts));
    const originalFindPackageFrom = vi.mocked(findPackageFrom).getMockImplementation()!;
    vi.mocked(findPackageFrom).mockImplementation((name, fromDir) =>
      name === 'bridge-1565'
        ? fromDir === '/repo/apps/remote'
          ? bridge
          : undefined
        : originalFindPackageFrom(name, fromDir)
    );
    try {
      const code = entryInjectedCode('vue', {
        vue: { singleton: true },
        'peer-consumer-1565': { singleton: true },
      });
      expect(code).toContain('import * as __mfLocalShare from "/resolved/vue";');
      expect(code).not.toContain('Promise.race([');
    } finally {
      installedPackageJson.mockImplementation(original);
      vi.mocked(findPackageFrom).mockImplementation(originalFindPackageFrom);
    }
  });

  function versionFirstHostCode(
    pkg: string,
    shared: Record<string, { singleton: boolean }> = { [pkg]: { singleton: true } }
  ) {
    currentOptions = normalizeModuleFederationOptions({
      name: 'host',
      remotes: { remote: 'remote@http://localhost:4174/remoteEntry.js' },
      shareStrategy: 'version-first',
      shared,
    });
    writeLoadShareModule(
      pkg,
      {
        name: pkg,
        from: '',
        version: '1.0.0',
        shareConfig: { singleton: true, requiredVersion: '*' },
        scope: 'default',
      },
      'build',
      getNormalizeModuleFederationOptions()
    );
    return writeSyncSpy.mock.calls.at(-1)?.[0] as string;
  }

  it('defers the local copy of a singleton a version-first host negotiates with remotes', () => {
    const code = versionFirstHostCode('vue');
    expect(code).not.toContain('import * as __mfLocalShare');
    expect(code).toContain('initPromise.then');
    expect(code).toContain('import("/resolved/vue").then((mod) => {');
  });

  it('keeps a negotiated singleton synchronous when a runtime-dependent peer reads it', () => {
    const code = versionFirstHostCode('vue', {
      vue: { singleton: true },
      'static-entry-consumer': { singleton: true },
    });
    expect(code).toContain('import * as __mfLocalShare from');
    expect(code).not.toContain('initPromise.then');
  });

  it('keeps a negotiated React singleton synchronous', () => {
    const code = versionFirstHostCode('react');
    expect(code).toContain('import * as __mfLocalShare from');
    expect(code).not.toContain('initPromise.then');
  });

  it('respects an explicitly eager entry-injected singleton', () => {
    const code = entryInjectedCode('vue', { vue: { singleton: true, eager: true } });
    expect(code).toContain('import * as __mfLocalShare from "/resolved/vue";');
    expect(code).not.toContain('Promise.race([');
  });

  it('defers a non-React CJS shim while keeping its React core dependency synchronous', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'calendar',
      hostInitInjectLocation: 'entry',
      exposes: { './Calendar': './src/Calendar.jsx' },
      remotes: { sub: { type: 'module', name: 'sub', entry: '/sub/remoteEntry.js' } },
      shared: {
        react: { singleton: true },
        'use-sync-external-store/shim/with-selector': { singleton: true },
      },
    });
    const pkg = 'use-sync-external-store/shim/with-selector';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.5.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.5.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    expect(generatedCode).not.toContain('import * as __mfLocalShare');
    expect(generatedCode).toContain('useSyncExternalStoreWithSelector');
    expect(generatedCode).toContain('Promise.race([');
    expect(generatedCode).toContain('if (import.meta.env.SSR)');
    expect(generatedCode).toContain(
      'import("/resolved/use-sync-external-store/shim/with-selector").then'
    );
    expect(generatedCode).not.toContain('import("mock-import-id").then');
    expect(generatedCode).not.toContain('await ');
  });

  it('keeps peer-consumed remote singleton fallbacks lazy without entry injection', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: {
        './App': './src/App.jsx',
      },
      shared: {
        react: {
          singleton: true,
        },
        'react-dom': {
          singleton: true,
        },
      },
    });
    const pkg = 'react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '19.2.4',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^19.2.4',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain('import * as __mfLocalShare from "react";');
    expect(generatedCode).toContain('import("/resolved/react").then((mod) => {');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).not.toContain('await ');
  });

  it('supports SSR and deferred client fallbacks for remote-only package subpath singletons', () => {
    currentOptions = normalizeModuleFederationOptions({
      name: 'remote',
      exposes: {
        './App': './src/App.jsx',
      },
      shared: {
        'lit/': {
          singleton: true,
        },
      },
    });
    const pkg = 'lit/directives/class-map.js';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.3.2',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.3.2',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).not.toContain(
      'import * as __mfLocalShare from "lit/directives/class-map.js";'
    );
    expect(generatedCode).toContain('if (import.meta.env.SSR');
    expect(generatedCode).toContain('import("lit/directives/class-map.js").then((mod) => {');
    expect(generatedCode).toContain(
      'export { __mf_default as default, exportModule as __moduleExports };'
    );
    expect(generatedCode).not.toContain('__prebuild__');
    expect(generatedCode).not.toContain('await ');
  });

  it('generates a live default binding for default-only vue singletons in serve mode', () => {
    const pkg = 'vue';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '3.5.29',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^3.5.29',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'serve', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
    const cacheDescriptor = '{"canonical":"default:vue","aliases":["vue"]}';

    expect(generatedCode).toContain('const __mfCacheGlobalKey =');
    expect(generatedCode).toContain('let __mfDefaultExport;');
    expect(generatedCode).toContain('const __mfApplySharedDefaultExport = (mod) => {');
    expect(generatedCode).toContain('__mfDefaultExport = mod.default ?? mod;');
    expect(generatedCode).toContain(
      `__mfSubscribeSharedCache(__mfModuleCache.share, ${cacheDescriptor}, __mfApplySharedDefaultExport);`
    );
    expect(generatedCode).toContain('__mfApplySharedDefaultExport(exportModule);');
    expect(generatedCode).toContain('export { __mfDefaultExport as default };');
    expect(generatedCode).toContain('export * from "mock-import-id"');
    expect(generatedCode).not.toContain('export default exportModule.default ?? exportModule');
    expect(generatedCode).not.toContain('module.exports = exportModule');
    expect(generatedCode).not.toContain('await ');
  });

  it('resolves workspace packages with dual ESM/CJS exports to the ESM entry instead of CJS', () => {
    const pkg = 'workspace-dual-format';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Should use ESM entry (.js), not CJS entry (.cjs)
    expect(generatedCode).toContain('/dist/index.js');
    expect(generatedCode).not.toContain('/dist/index.cjs');
    expect(generatedCode).not.toContain('module.exports');
  });
});

describe('writePreBuildLibPath', () => {
  beforeEach(() => {
    currentOptions = normalizeModuleFederationOptions({ name: 'test' });
    setTreeShakingBuildMode(false, getNormalizeModuleFederationOptions());
    writeSyncSpy.mockClear();
  });

  it.each([
    ['react/jsx-runtime', 'jsx'],
    ['react/jsx-dev-runtime', 'jsxDEV'],
  ])('links %s against named-only and default-wrapped ESM providers', (pkg, exportName) => {
    const dataUrl = (source: string) =>
      `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

    for (const hasDefault of [false, true]) {
      const providerSource = `
        export const Fragment = Symbol.for('react.fragment');
        export const jsx = () => 'namespace';
        export const jsxs = jsx;
        export const jsxDEV = jsx;
        ${hasDefault ? "export default { Fragment, jsx: () => 'default', jsxs: () => 'default', jsxDEV: () => 'default' };" : ''}
      `;
      const providerUrl = dataUrl(providerSource);
      writePreBuildLibPath(pkg, undefined, getNormalizeModuleFederationOptions());
      const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expect(generatedCode).toContain(JSON.stringify(pkg));
      const wrapperUrl = dataUrl(
        generatedCode.replaceAll(JSON.stringify(pkg), JSON.stringify(providerUrl))
      );
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
        import assert from 'node:assert/strict';
        const provider = await import(${JSON.stringify(providerUrl)});
        const wrapper = await import(${JSON.stringify(wrapperUrl)});
        const expected = provider.default ?? provider;
        assert.equal(wrapper.default, expected);
        assert.equal(wrapper.Fragment, expected.Fragment);
        assert.equal(wrapper[${JSON.stringify(exportName)}], expected[${JSON.stringify(exportName)}]);
        assert.equal(wrapper[${JSON.stringify(exportName)}](), ${JSON.stringify(hasDefault ? 'default' : 'namespace')});
        ${pkg === 'react/jsx-runtime' ? 'assert.equal(wrapper.jsxs, expected.jsxs);' : ''}
      `,
        ],
        { encoding: 'utf8', timeout: 10_000 }
      );

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it('keeps the prebuild fallback full and materializes a distinct optimized container', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: false,
        strictVersion: false,
        requiredVersion: '^1.0.0',
        treeShaking: { mode: 'runtime-infer', usedExports: ['get'] },
      },
      scope: 'default',
    };

    setTreeShakingBuildMode(true, getNormalizeModuleFederationOptions());
    try {
      writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());

      const generated = writeSyncSpy.mock.calls.map((call) => call[0] as string);
      const optimizedContainer = generated.find((code) => code.includes('__mfTreeShakenModule'));
      const fullFallback = generated.find((code) =>
        code.includes('import * as __mfPrebuildNamespace')
      );

      expect(optimizedContainer).toContain('import { get as __mfTreeShaken_0 }');
      expect(optimizedContainer).toContain('__mf_tree_shaking_graph__=mock-package-with-reserved');
      expect(optimizedContainer).not.toContain('__prebuild__');
      expect(optimizedContainer).toContain('function get()');
      expect(optimizedContainer).toContain('async function init() {}');
      expect(optimizedContainer).toContain('const usedExports = ["get"]');
      expect(fullFallback).toContain('const __mf_0 = __mfPrebuildExports["delete"]');
      expect(fullFallback).toContain('const __mf_2 = __mfPrebuildExports["request"]');
      expect(
        hasTreeShakingSharedProvider(pkg, mockShareItem, getNormalizeModuleFederationOptions())
      ).toBe(true);
      expect(getTreeShakingSharedProviderImportId(pkg, getNormalizeModuleFederationOptions())).toBe(
        'mock-import-id'
      );

      writeSyncSpy.mockClear();
      writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());
      const loadShareCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;
      expect(loadShareCode).toContain('__mfReadTreeShakingSharedSelection');
      expect(loadShareCode).toContain('"test"');
      expect(loadShareCode).toContain('pendingShareLoads');
      expect(loadShareCode).not.toContain('import * as __mfLocalShare');
    } finally {
      setTreeShakingBuildMode(false, getNormalizeModuleFederationOptions());
    }
  });

  it('defines __proto__ as an own export property in optimized containers', () => {
    const pkg = 'mock-package-with-reserved';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: false,
        requiredVersion: '^1.0.0',
        treeShaking: { mode: 'runtime-infer', usedExports: ['__proto__'] },
      },
      scope: 'default',
    };

    setTreeShakingBuildMode(true, getNormalizeModuleFederationOptions());
    try {
      writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());
      const optimizedContainer = writeSyncSpy.mock.calls
        .map((call) => call[0] as string)
        .find((code) => code.includes('__mfTreeShakenModule'));

      expect(optimizedContainer).toContain('["__proto__"]: __mfTreeShaken_0');
      expect(optimizedContainer).not.toContain('"__proto__": __mfTreeShaken_0');
    } finally {
      setTreeShakingBuildMode(false, getNormalizeModuleFederationOptions());
    }
  });

  it('writes a real package re-export so Vite optimizeDeps does not prebundle an empty module', () => {
    const pkg = 'ag-grid-react';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '34.1.2',
      shareConfig: {
        singleton: false,
        strictVersion: false,
        requiredVersion: '^34.1.2',
      },
      scope: 'default',
    };

    writePreBuildLibPath(pkg, mockShareItem, getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('import * as __mfPrebuildExports from "ag-grid-react";');
    expect(generatedCode).toContain('export * from "ag-grid-react";');
    expect(generatedCode).toContain(
      'export default Reflect.get(__mfPrebuildExports, "default") ?? __mfPrebuildExports;'
    );
  });

  // Regression: the namedExports branch previously emitted
  // `export default __mfPrebuildExports` (the namespace object) instead of
  // unwrapping `.default`. That broke CJS-interop `import React from 'react'`
  // consumers, whose real default lives at `namespace.default`.
  // Fix: emit `namespace.default ?? namespace`, matching the fallback branch.
  it('unwraps namespace.default in the named-exports branch for CJS-interop consumers', () => {
    writePreBuildLibPath(
      'mock-package-with-reserved',
      undefined,
      getNormalizeModuleFederationOptions()
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'export default Reflect.get(__mfPrebuildNamespace, "default") ?? __mfPrebuildNamespace;'
    );
    expect(generatedCode).not.toMatch(/export default __mfPrebuildExports;\s*$/m);
  });

  it('uses node conditional exports for SSR prebuild wrappers', () => {
    writePreBuildLibPath(
      'mock-package-browser-conditional',
      undefined,
      getNormalizeModuleFederationOptions(),
      ['node', 'import', 'default']
    );

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain('__mf_0 as serverOnly');
    expect(generatedCode).not.toContain('clientOnly');
    expect(generatedCode).not.toContain('workerOnly');
  });

  // ── pendingShareLoads: deferred export assignment ──────────────────────────
  //
  // Race condition: init() seeds __mfModuleCache.share with the loadShare
  // module's _exports (getters returning undefined until initPromise
  // resolves + ESM import completes). When a cached exportModule exists at
  // loadShare evaluation time (seeded by initHost -> runtime.loadShare), the
  // else branch applies exports synchronously — the cache is already populated
  // and remotes have no bootstrap to await pendingShareLoads.
  // The undefined branch (cache miss) defers via pendingShareLoads for the
  // host bootstrap to await.

  it('applies lazy share exports synchronously in else branch (build mode)', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // The else branch (cached exportModule) must apply exports synchronously
    // instead of deferring to pendingShareLoads (remotes have no bootstrap).
    // There are two else branches: inner (SSR vs client) and outer (cached vs undefined).
    // Find the outer else — the last one in the generated code.
    const elseMatches = [...generatedCode.matchAll(/} else \{/g)];
    const outerElse = elseMatches[elseMatches.length - 1];
    expect(outerElse).toBeDefined();
    const afterElse = generatedCode.slice(outerElse.index, outerElse.index + 200);
    expect(afterElse).toContain('__mfApplyLazyShareExports');
    expect(afterElse).not.toContain('pendingShareLoads');
  });

  it('tracks lazy share load in client-side undefined branch (build mode)', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // The non-SSR undefined branch must also use pendingShareLoads
    // instead of a bare initPromise.then()
    expect(generatedCode).toContain('pendingShareLoads');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain('__mfReadSharedCache(__mfModuleCache.share');
    expect(generatedCode).toContain('if (exportModule !== undefined)');
    expect(generatedCode).toContain('return import(');

    expect(generatedCode).toContain('__mfTrackPendingShareLoad(initPromise.then');
    expect(generatedCode).not.toContain(
      '(__mfModuleCache.pendingShareLoads ||= []).push(initPromise.then'
    );
  });

  it('does not use bare initPromise.then without pendingShareLoads in build mode', () => {
    const pkg = 'workspace-shared-lib';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: '1.0.0',
      shareConfig: {
        singleton: true,
        strictVersion: false,
        requiredVersion: '^1.0.0',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // Every initPromise.then() must be wrapped in the pending-share tracker.
    const trackerCount = (generatedCode.match(/__mfTrackPendingShareLoad/g) || []).length;
    const thenCount = (generatedCode.match(/initPromise\.then/g) || []).length;
    expect(trackerCount).toBeGreaterThanOrEqual(thenCount);
    expect(generatedCode).not.toContain(
      '(__mfModuleCache.pendingShareLoads ||= []).push(initPromise.then'
    );
  });

  it('tracks host-provided share load in else branch (import: false)', () => {
    const pkg = 'host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'default',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions());

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    // For import:false shares using generateDeferredHostProvidedExports,
    // the else branch (cache already populated) must apply exports synchronously
    expect(generatedCode).toContain('__mfApplyHostProvidedExports');
    expect(generatedCode).toContain('__mfModuleCache.share');
    expect(generatedCode).toContain('initPromise.then');
    expect(generatedCode).toContain('__mfTrackPendingShareLoad(initPromise.then');
    expect(generatedCode).not.toContain(
      '(__mfModuleCache.pendingShareLoads ||= []).push(initPromise.then'
    );
  });

  it('tracks react-server shared loads in the react-server module cache', () => {
    const pkg = 'react-server-host-only-dep';
    const mockShareItem: ShareItem = {
      name: pkg,
      from: '',
      version: undefined,
      shareConfig: {
        import: false,
        singleton: true,
        strictVersion: false,
        requiredVersion: '*',
      },
      scope: 'react-server',
    };

    writeLoadShareModule(pkg, mockShareItem, 'build', getNormalizeModuleFederationOptions(), [
      'react-server',
      'node',
      'import',
      'module',
      'default',
    ]);

    const generatedCode = writeSyncSpy.mock.calls.at(-1)?.[0] as string;

    expect(generatedCode).toContain(
      'const __mfCacheGlobalKey = "__mf_module_cache_react_server__";'
    );
    expect(generatedCode).toContain('__mfTrackPendingShareLoad(initPromise.then');
    expect(generatedCode).not.toContain(
      '(__mfModuleCache.pendingShareLoads ||= []).push(initPromise.then'
    );
  });
});

describe('getRequiredNamedExports side effects', () => {
  beforeEach(() => {
    sideEffectChannels.length = 0;
  });

  afterEach(() => {
    // Release anything the fixtures opened so one case cannot influence the next.
    for (const channel of sideEffectChannels) {
      channel.port1.close();
      channel.port2.close();
    }
    sideEffectChannels.length = 0;
  });

  it('leaves no port keeping the event loop alive after requiring a side-effectful package', () => {
    const portsBefore = loopKeepingPortCount();

    getSharedNamedExports('mock-package-side-effect');

    expect(sideEffectChannels).toHaveLength(1);
    expect(loopKeepingPortCount()).toBe(portsBefore);
  });

  it('returns the required package named exports unchanged while containing its handles', () => {
    expect(getSharedNamedExports('mock-package-side-effect')).toEqual(['sideEffectExport']);
  });

  it('returns undefined and leaves no port alive when the package throws while evaluating', () => {
    const portsBefore = loopKeepingPortCount();

    expect(getSharedNamedExports('mock-package-side-effect-throws')).toBeUndefined();

    expect(sideEffectChannels).toHaveLength(1);
    expect(loopKeepingPortCount()).toBe(portsBefore);
  });

  it('still reports named exports when the undocumented handle list is unavailable', () => {
    const processWithHandles = process as NodeJS.Process & {
      _getActiveHandles?: () => unknown[];
    };
    const original = processWithHandles._getActiveHandles;
    delete processWithHandles._getActiveHandles;

    try {
      expect(getSharedNamedExports('mock-package-side-effect')).toEqual(['sideEffectExport']);
    } finally {
      processWithHandles._getActiveHandles = original;
    }
  });
});

describe('loadShare wrapper coalescing eligibility', () => {
  // VirtualModule ids are mocked here, so match the import shape, not the id.
  const HELPERS_IMPORT = /import \{[^}]*__mfGetSharedCacheDescriptor[^}]*\} from "/;
  const INLINED_HELPERS = 'const __mfGetSharedCacheDescriptor =';

  const shareItem = (overrides: Partial<ShareItem['shareConfig']> = {}): ShareItem => ({
    name: 'host-only-dep',
    from: '',
    version: undefined,
    shareConfig: {
      singleton: true,
      strictVersion: false,
      requiredVersion: '*',
      ...overrides,
    },
    scope: 'default',
  });

  // Exposing something makes the container a remote, which is what makes its
  // singleton wrappers reach the fallback lazily.
  const write = (pkg: string, item: ShareItem, command: 'serve' | 'build', asRemote = true) => {
    const options = normalizeModuleFederationOptions({
      name: 'test',
      ...(asRemote ? { exposes: { './Module': './module.js' } } : {}),
    });
    writeLoadShareModule(pkg, item, command, options);
    return {
      code: writeSyncSpy.mock.calls.at(-1)?.[0] as string,
      coalescable: isCoalescableLoadShareWrapper(pkg, options),
    };
  };

  beforeEach(() => {
    writeSyncSpy.mockClear();
    hasPackageDependencyMock.mockReturnValue(false);
    packageDetectionCwdMock.mockReturnValue('/repo/apps/remote');
  });

  const SHARE_WITH_LAZY_FALLBACK = 'mock-package-with-reserved';

  it('merges a wrapper that reaches its fallback only through import()', () => {
    const pkg = SHARE_WITH_LAZY_FALLBACK;
    const { code, coalescable } = write(pkg, { ...shareItem(), name: pkg }, 'build');

    expect(code).not.toContain('import * as __mfLocalShare');
    expect(code).not.toContain('export * from');
    expect(coalescable).toBe(true);
    expect(code).toMatch(HELPERS_IMPORT);
    expect(code).not.toContain(INLINED_HELPERS);
  });

  it('keeps a wrapper that statically imports its local payload on its own', () => {
    const pkg = SHARE_WITH_LAZY_FALLBACK;
    // Same share consumed by a host: it holds the payload as a static import.
    const { code, coalescable } = write(pkg, { ...shareItem(), name: pkg }, 'build', false);

    expect(code).toContain('import * as __mfLocalShare');
    expect(coalescable).toBe(false);
    expect(code).toContain(INLINED_HELPERS);
  });

  it.each([
    ['an eager wrapper, which has its own chunk', shareItem({ eager: true })],
    ['a consume-only wrapper, which the bundler chunks', shareItem({ import: false })],
  ])('leaves the helpers inlined in %s', (_label, item) => {
    const pkg = SHARE_WITH_LAZY_FALLBACK;
    const { code, coalescable } = write(pkg, { ...item, name: pkg }, 'build');

    expect(coalescable).toBe(false);
    expect(code).toContain(INLINED_HELPERS);
  });

  it('never merges in serve mode, where the dep pre-bundler cannot resolve the helper id', () => {
    const pkg = SHARE_WITH_LAZY_FALLBACK;
    const { code, coalescable } = write(pkg, { ...shareItem(), name: pkg }, 'serve');

    expect(coalescable).toBe(false);
    expect(code).toContain(INLINED_HELPERS);
  });

  it('drops a wrapper the server build gives a local-payload import', () => {
    const pkg = SHARE_WITH_LAZY_FALLBACK;
    const options = normalizeModuleFederationOptions({
      name: 'test',
      exposes: { './Module': './module.js' },
    });
    writeLoadShareModule(pkg, { ...shareItem(), name: pkg }, 'build', options);
    expect(isCoalescableLoadShareWrapper(pkg, options)).toBe(true);

    // prependWorkspaceSingletonSsrImport adds this edge in the load hook.
    markLoadShareWrapperNotCoalescable(pkg, options);

    expect(isCoalescableLoadShareWrapper(pkg, options)).toBe(false);
  });
});
