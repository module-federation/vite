import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAst } from 'rollup/parseAst';

const { getIsRolldownMock, getInstalledPackageEntryMock } = vi.hoisted(() => ({
  getIsRolldownMock: vi.fn(() => true),
  getInstalledPackageEntryMock: vi.fn((): string | undefined => undefined),
}));

vi.mock('../../utils/packageUtils', () => ({
  getIsRolldown: getIsRolldownMock,
  getInstalledPackageEntry: getInstalledPackageEntryMock,
}));

import { createTempProject, writeFiles } from '../../utils/__tests__/tempProject';
import { getHookHandler } from '../../utils/__tests__/viteHookHelpers';
import { pluginRemoteNamedExports } from '../pluginRemoteNamedExports';
import { filterStaticRemotes } from '../../virtualModules/__tests__/staticRemotes';

const OPTIONS = {
  remotes: {
    remoteApp: { external: ['remoteApp'], shareScope: 'default' },
    otherRemote: { external: ['otherRemote'], shareScope: 'default' },
  },
} as any;

function createContext(parseError = false) {
  return {
    meta: { viteVersion: '8.0.0', rolldownVersion: '1.0.0' },
    parse(code: string) {
      if (parseError) throw new Error('Parse error');
      return parseAst(code);
    },
    async resolve(): Promise<{ id: string } | null> {
      return null;
    },
  };
}

const callTransform = (plugin: any, context: object, code: string, id: string): Promise<any> =>
  getHookHandler<object, string[], Promise<any>>(plugin.transform)!.call(context, code, id);

async function transform(code: string, id = '/src/app.js', parseError = false, options = OPTIONS) {
  const plugin = pluginRemoteNamedExports(options);
  const ctx = createContext(parseError);
  const result = await callTransform(plugin, ctx, code, id);
  return result?.code as string | undefined;
}

describe('pluginRemoteNamedExports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getInstalledPackageEntryMock.mockReturnValue(undefined);
    getIsRolldownMock.mockReturnValue(true);
  });

  // ── bail-out conditions ──────────────────────────────────────

  describe('bail-out', () => {
    it('runs in non-rolldown dev', async () => {
      getIsRolldownMock.mockReturnValue(false);
      const plugin = pluginRemoteNamedExports(OPTIONS);
      const result = await callTransform(
        plugin,
        createContext(),
        'import { foo } from "remoteApp/utils";',
        '/src/app.js'
      );
      expect(result?.code).toContain('__moduleExports');
    });

    it('skips specifiers another plugin resolved to a non-remote module', async () => {
      const plugin = pluginRemoteNamedExports(OPTIONS);
      const ctx = { ...createContext(), resolve: async () => ({ id: '/src/stubs/utils.ts' }) };
      const result = await callTransform(
        plugin,
        ctx,
        'import { foo } from "remoteApp/utils";',
        '/src/app.js'
      );
      expect(result).toBeUndefined();
    });

    it('does not parse a module with a remote name only in an identifier', async () => {
      const ctx = { ...createContext(), parse: vi.fn() };
      const code = 'import x from "./x"; export const remoteAppTotal = x;';
      await callTransform(pluginRemoteNamedExports(OPTIONS), ctx, code, '/src/app.js');
      expect(ctx.parse).not.toHaveBeenCalled();
    });

    it('matches quoted aliases literally, including a later alias with regex characters', async () => {
      const plugin = pluginRemoteNamedExports({
        ...OPTIONS,
        remotes: { ...OPTIONS.remotes, 'a+b.shop': OPTIONS.remotes.remoteApp },
      });
      const ctx = { ...createContext(), parse: vi.fn(createContext().parse) };
      await callTransform(plugin, ctx, 'import x from "aaabXshop/Foo"', '/src/app.js');
      expect(ctx.parse).not.toHaveBeenCalled();
      await callTransform(plugin, ctx, 'import x from "a+b.shop/Foo"', '/src/app.js');
      expect(ctx.parse).toHaveBeenCalledOnce();
    });

    it('skips when no remotes configured', async () => {
      const result = await transform(
        'import { foo } from "remoteApp/utils"',
        '/src/app.js',
        false,
        { remotes: {} } as any
      );
      expect(result).toBeUndefined();
    });

    it('skips non-JS files', async () => {
      const result = await transform('import { foo } from "remoteApp/utils"', '/src/styles.css');
      expect(result).toBeUndefined();
    });

    it('skips files that do not mention any remote', async () => {
      const result = await transform('import { foo } from "lodash"', '/src/app.js');
      expect(result).toBeUndefined();
    });

    it('skips federation internal modules (__loadRemote__)', async () => {
      const result = await transform(
        'import { foo } from "remoteApp/utils"',
        '/virtual/__loadRemote__remoteApp.js'
      );
      expect(result).toBeUndefined();
    });

    it('skips relative imports of chunks that are named after a remote module', async () => {
      const code = 'import { a } from "./remoteApp__loadRemote__utils.mjs"; a();';
      expect(await transform(code)).toBeUndefined();
    });

    it('skips federation internal modules (__loadShare__)', async () => {
      const result = await transform(
        'import { foo } from "remoteApp/utils"',
        '/virtual/__loadShare__react.js'
      );
      expect(result).toBeUndefined();
    });
  });

  // ── static named imports (AST path) ─────────────────────────

  describe('static named imports', () => {
    it('awaits the remotes of every federation instance that rewrites the file', async () => {
      const first = await transform(
        'import { a } from "firstRemote/x";\nexport { b } from "firstRemote/y";\nimport { c } from "secondRemote/z";',
        '/src/app.js',
        false,
        { remotes: { firstRemote: {} } } as any
      );
      const result = await transform(first!, '/src/app.js', false, {
        remotes: { secondRemote: {} },
      } as any);
      expect(result).toContain('import { __moduleExports as __mf_ns_3, ');
      expect(result?.match(/export const __mf_remote_dependency_pending = .*/g)).toEqual([
        'export const __mf_remote_dependency_pending = Promise.all([__mf_ns_3_pending, __mf_ns_0_pending, __mf_ns_1_pending]);',
      ]);
    });

    it('rewrites named import', async () => {
      const result = await transform('import { foo } from "remoteApp/utils";');
      expect(result).toContain('import { __moduleExports as');
      expect(result).toContain('__mf_remote_pending as __mf_ns_0_pending');
      expect(result).toContain(
        'export const __mf_remote_dependency_pending = Promise.all([__mf_ns_0_pending]);'
      );
      expect(result).not.toContain('await ');
      expect(result).toContain('let foo;');
      expect(result).toContain('if (__mf_ns_0 && "foo" in __mf_ns_0)');
      expect(result).toContain('__mf_ns_0_pending.then(() =>');
      expect(result).not.toContain('const { foo: foo } = __mf_ns_0;');
      expect(result).not.toContain('import { foo }');
    });

    it('rewrites class bases to direct named bindings without proxies', async () => {
      const result = await transform(
        ['import { View } from "remoteApp/utils";', 'class Foo extends View {}'].join('\n')
      );

      expect(result).toContain('let View;');
      expect(result).not.toContain('await ');
    });

    it('rewrites multiple named imports', async () => {
      const result = await transform('import { foo, bar, baz } from "remoteApp/utils";');
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;\nlet bar;\nlet baz;');
    });

    it('rewrites aliased import', async () => {
      const result = await transform('import { foo as myFoo } from "remoteApp/utils";');
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let myFoo;');
    });

    it('rewrites default + named imports', async () => {
      const result = await transform('import Default, { foo } from "remoteApp/utils";');
      expect(result).toContain('default as Default');
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;');
    });

    it('skips default-only import', async () => {
      const result = await transform('import Default from "remoteApp/utils";');
      expect(result).toBeUndefined();
    });

    it('does not touch non-remote imports', async () => {
      const code = ['import { foo } from "remoteApp/utils";', 'import { bar } from "lodash";'].join(
        '\n'
      );
      const result = await transform(code);
      expect(result).toContain('__moduleExports');
      expect(result).toContain('import { bar } from "lodash"');
    });

    it('handles bare remote name (no subpath)', async () => {
      const result = await transform('import { foo } from "remoteApp";');
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;');
    });

    it('skips bare remote-name rewrites inside node_modules files when that package is installed', async () => {
      getInstalledPackageEntryMock.mockReturnValue('/repo/node_modules/remoteApp/index.js');
      const result = await transform(
        'import { foo } from "remoteApp";',
        '/repo/node_modules/some-package/index.js'
      );
      expect(result).toBeUndefined();
    });

    it('rewrites bare remote names inside node_modules files when no such package is installed', async () => {
      const result = await transform(
        'import { foo } from "remoteApp";',
        '/repo/node_modules/some-package/index.js'
      );
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;');
    });

    it('wraps bare-name dynamic import from node_modules when no such package is installed', async () => {
      const result = await transform(
        'const m = import("remoteApp");',
        '/repo/node_modules/some-library/dist/index.js'
      );
      expect(result).toContain('.then(function(__mf_m__)');
      expect(result).toContain('__moduleExports');
    });

    it('still rewrites remote subpaths inside node_modules files', async () => {
      const result = await transform(
        'import { foo } from "remoteApp/utils";',
        '/repo/node_modules/some-package/index.js'
      );
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;');
    });

    it('handles multiple remotes in one file', async () => {
      const code = [
        'import { foo } from "remoteApp/utils";',
        'import { bar } from "otherRemote/helpers";',
      ].join('\n');
      const result = await transform(code);
      expect(result).toContain('let foo;');
      expect(result).toContain('let bar;');
    });

    it('rewrites multiple remote imports to direct named bindings', async () => {
      const code = [
        'import { useAuth } from "remoteApp/auth";',
        'import { useShellStore } from "otherRemote/shellStore";',
      ].join('\n');
      const result = await transform(code);
      expect(result).toContain('let useAuth;');
      expect(result).toContain('let useShellStore;');
    });
  });

  // ── namespace imports ────────────────────────────────────────

  describe('namespace imports', () => {
    it('rewrites namespace import', async () => {
      const result = await transform('import * as utils from "remoteApp/utils";');
      expect(result).toContain(
        'import { __moduleExports as utils, __mf_remote_pending as utils__mf_pending }'
      );
      expect(result).toContain(
        'export const __mf_remote_dependency_pending = Promise.all([utils__mf_pending]);'
      );
      expect(result).not.toContain('await ');
      expect(result).not.toContain('import *');
    });
  });

  // ── dynamic imports ──────────────────────────────────────────

  describe('dynamic imports', () => {
    it('wraps dynamic import with .then()', async () => {
      const result = await transform('const m = import("remoteApp/utils");');
      expect(result).toContain('.then(function(__mf_m__)');
      expect(result).toContain('__moduleExports');
    });

    it.each(['remoteApp/utils', '/virtual/remoteApp__loadRemote__utils.js'])(
      'does not leave the import of %s directly after await, where Vite narrows it',
      async (source) => {
        const result = await transform(`const { foo } = await import("${source}");`);
        expect(result).toContain('const { foo } = await Promise.resolve(import(');
      }
    );

    it('wraps tagged remote imports after Vite rewrites the source id', async () => {
      const result = await transform(
        'const m = import("/virtual/remoteApp__loadRemote__utils.js");'
      );
      expect(result).toContain('.then(function(__mf_m__)');
      expect(result).toContain('__moduleExports');
    });

    it('does not wrap non-remote dynamic import', async () => {
      // "remoteApp" is mentioned in a comment, but the import is for lodash
      const code = '// uses remoteApp\nconst m = import("lodash");';
      const result = await transform(code);
      expect(result).toBeUndefined();
    });

    it('gracefully returns module if __moduleExports missing', async () => {
      const result = await transform('const m = import("remoteApp/utils");');
      expect(result).toContain('return __mf_flat_ns__');
    });

    it('unwraps Vite 7 nested default namespaces for dynamic imports', async () => {
      const result = await transform('const m = import("remoteApp/utils");');
      expect(result).toContain('__mf_m__.default.__esModule');
      expect(result).toContain('__mf_nested_ns__.default = __mf_nested_e__.default');
    });

    it('does not wrap remote-looking dynamic imports inside comments or literals', async () => {
      const cases = [
        '// Example: import("remoteApp/utils")',
        '/* Example: import("remoteApp/utils") */',
        'const docs = "Example: import(\"remoteApp/utils\")";',
        'const docs = `Example: import("remoteApp/utils")`;',
      ];

      for (const code of cases) {
        await expect(transform(code)).resolves.toBeUndefined();
      }
    });
  });

  // ── re-exports ───────────────────────────────────────────────

  describe('local dynamic imports', () => {
    const LOADED_FIRST = { ...OPTIONS, shareStrategy: 'loaded-first' } as any;
    let dir: string;

    beforeEach(() => {
      dir = createTempProject();
    });

    async function transformEntry(code: string, options = LOADED_FIRST) {
      const plugin = pluginRemoteNamedExports(options);
      const ctx = {
        ...createContext(),
        async resolve(source: string, importer: string) {
          return source.startsWith('.')
            ? { id: path.resolve(path.dirname(importer), source) }
            : null;
        },
      };
      const result = await callTransform(plugin, ctx, code, path.join(dir, 'entry.js'));
      return result?.code as string | undefined;
    }

    it('waits for remotes the target imports statically, transitively', async () => {
      writeFiles(dir, {
        'page.js': 'import "./widget.js";\nexport const render = () => {};',
        'widget.js': 'import { foo } from "remoteApp/utils";\nexport const widget = foo;',
      });
      const result = await transformEntry('import("./page.js").then((m) => m.render());');
      expect(result).toContain(
        'Promise.all([import("remoteApp/utils").then(function(__mf_m__) { return __mf_m__.__mf_remote_pending; })]).then(function() { return import("./page.js"); }).then((m) => m.render());'
      );
    });

    it('does not wait for a remote a TypeScript target only uses as a type', async () => {
      writeFiles(dir, {
        'page.ts':
          'import { Props } from "remoteApp/utils";\nexport const page = (props: Props) => props;',
      });
      expect(await transformEntry('import("./page.ts");')).toBeUndefined();
    });

    it('waits for a remote a TypeScript target uses as a value', async () => {
      writeFiles(dir, {
        'page.ts': 'import { foo, Props } from "remoteApp/utils";\nexport const page: Props = foo;',
      });
      expect(await transformEntry('import("./page.ts");')).toContain('import("remoteApp/utils")');
    });

    it('waits for a type-only remote import that verbatimModuleSyntax keeps', async () => {
      writeFiles(dir, {
        'tsconfig.json': '{ "compilerOptions": { "verbatimModuleSyntax": true } }',
        'page.ts':
          'import { Props } from "remoteApp/utils";\nexport const page = (props: Props) => props;',
      });
      expect(await transformEntry('import("./page.ts");')).toContain('import("remoteApp/utils")');
    });

    it('does not wait for remotes behind a nested dynamic import', async () => {
      writeFiles(dir, {
        'page.js': 'export const load = () => import("./widget.js");',
        'widget.js': 'import { foo } from "remoteApp/utils";\nexport const widget = foo;',
      });
      expect(await transformEntry('import("./page.js");')).toBeUndefined();
    });

    it('leaves targets without remote imports untouched', async () => {
      writeFiles(dir, { 'page.js': 'export const render = () => {};' });
      expect(await transformEntry('import("./page.js");')).toBeUndefined();
    });

    it('does not rewrite under version-first, which preloads these remotes', async () => {
      writeFiles(dir, {
        'page.js': 'import { foo } from "remoteApp/utils";\nexport const page = foo;',
      });
      expect(await transformEntry('import("./page.js");', OPTIONS)).toBeUndefined();
    });

    it('waits under version-first when the entry bootstrap cannot know these remotes yet', async () => {
      writeFiles(dir, {
        'page.js': 'import { foo } from "remoteApp/utils";\nexport const page = foo;',
      });
      const options = { ...OPTIONS, hostInitInjectLocation: 'entry' } as any;
      expect(await transformEntry('import("./page.js");', options)).toContain(
        'Promise.allSettled([import("remoteApp/utils")'
      );
    });
  });

  describe('re-exports', () => {
    it('rewrites named re-export', async () => {
      const result = await transform('export { foo } from "remoteApp/utils";');
      expect(result).toContain('import { __moduleExports as');
      expect(result).toContain('__mf_remote_pending as __mf_ns_0_pending');
      expect(result).toContain(
        'export const __mf_remote_dependency_pending = Promise.all([__mf_ns_0_pending]);'
      );
      expect(result).not.toContain('await ');
      expect(result).toContain('__mf_re_');
      expect(result).toContain('if (__mf_ns_0 && "foo" in __mf_ns_0)');
      expect(result).not.toContain('let __mf_re_1 = __mf_ns_0["foo"]');
      expect(result).toContain('as foo');
    });

    it('rewrites aliased re-export', async () => {
      const result = await transform('export { foo as myFoo } from "remoteApp/utils";');
      expect(result).toContain('as myFoo');
    });

    it('warns on export * from remote', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await transform('export * from "remoteApp/utils";');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('export * from'));
      expect(result).toBeUndefined();
      warnSpy.mockRestore();
    });
  });

  // ── scanner fallback (TypeScript files) ──────────────────────

  describe('scanner fallback', () => {
    // parseError=true forces the catch path → esLexerFallbackTransform

    it('rewrites named import via fallback', async () => {
      const result = await transform(
        'import { foo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('__moduleExports');
      expect(result).toContain('let foo;');
    });

    it('rewrites namespace import via fallback', async () => {
      const result = await transform(
        'import * as utils from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain(
        'import { __moduleExports as utils, __mf_remote_pending as utils__mf_pending }'
      );
      expect(result).toContain(
        'export const __mf_remote_dependency_pending = Promise.all([utils__mf_pending]);'
      );
      expect(result).not.toContain('await ');
    });

    it('rewrites default + named import via fallback', async () => {
      const result = await transform(
        'import Default, { foo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('default as Default');
      expect(result).toContain('let foo;');
    });

    it('wraps dynamic import via fallback', async () => {
      const result = await transform('const m = import("remoteApp/utils");', '/src/app.tsx', true);
      expect(result).toContain('.then(function(__mf_m__)');
    });

    it('rewrites re-export via fallback', async () => {
      const result = await transform(
        'export { foo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('import { __moduleExports as');
      expect(result).toContain('__mf_re_');
    });

    it('skips type-only imports via fallback', async () => {
      const result = await transform(
        'import type { Foo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toBeUndefined();
    });

    it('does not record type-only or textual imports as static remotes', async () => {
      const options = {
        ...OPTIONS,
        remotes: {
          ...OPTIONS.remotes,
        },
      } as any;
      await transform(
        [
          '// import { ignored } from "remoteApp/comment";',
          'const text = "import { ignored } from \\"remoteApp/string\\"";',
          'import type { Foo } from "remoteApp/type";',
          'import { foo } from "remoteApp/runtime";',
        ].join('\n'),
        '/src/app.tsx',
        false,
        options
      );

      const candidates = [
        'remoteApp/comment',
        'remoteApp/string',
        'remoteApp/type',
        'remoteApp/runtime',
      ];
      expect(filterStaticRemotes(candidates, options)).toEqual(['remoteApp/runtime']);
    });

    it('skips default-only import via fallback', async () => {
      const result = await transform(
        'import Default from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toBeUndefined();
    });

    it('warns on export * via fallback', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await transform('export * from "remoteApp/utils";', '/src/app.tsx', true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('export * from'));
      warnSpy.mockRestore();
    });

    it('handles unparseable content gracefully (e.g. vue SFC)', async () => {
      const vueSfc = [
        '<template><div>{{ msg }}</div></template>',
        '<script setup>',
        'import { foo } from "remoteApp/utils";',
        '</script>',
      ].join('\n');
      const result = await transform(vueSfc, '/src/App.vue', true);
      expect(result).toBeUndefined();
    });

    it('handles aliased import via fallback', async () => {
      const result = await transform(
        'import { foo as myFoo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('let myFoo;');
    });

    it('keeps runtime specifiers and skips inline type specifiers via fallback', async () => {
      const result = await transform(
        [
          'import Default, {',
          '  type Foo,',
          '  foo as myFoo,',
          '  bar,',
          '} from "remoteApp/utils";',
        ].join('\n'),
        '/src/app.tsx',
        true
      );
      expect(result).toContain('default as Default');
      expect(result).toContain('let myFoo;\nlet bar;');
      expect(result).not.toContain('type Foo');
    });

    it('handles aliased re-export via fallback', async () => {
      const result = await transform(
        'export { foo as myFoo } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('as myFoo');
    });

    it('keeps runtime re-exports and skips type re-exports via fallback', async () => {
      const result = await transform(
        'export { type Foo, foo as myFoo, bar } from "remoteApp/utils";',
        '/src/app.tsx',
        true
      );
      expect(result).toContain('as myFoo');
      expect(result).toContain('as bar');
      expect(result).not.toContain('type Foo');
    });

    it('rewrites namespace import in raw JSX via regex fallback', async () => {
      const result = await transform(
        [
          'import * as routesRemote from "remoteApp/routes";',
          '',
          'export function App() {',
          '  return <div>{routesRemote.foo}</div>;',
          '}',
        ].join('\n'),
        '/src/app.jsx',
        true
      );
      expect(result).toContain(
        'import { __moduleExports as routesRemote, __mf_remote_pending as routesRemote__mf_pending }'
      );
      expect(result).toContain(
        'export const __mf_remote_dependency_pending = Promise.all([routesRemote__mf_pending]);'
      );
      expect(result).not.toContain('await ');
      expect(result).not.toContain('import * as routesRemote');
    });

    it('does not rewrite remote-looking imports inside comments or literals via fallback', async () => {
      const cases = [
        '// import("remoteApp/utils")',
        '/*\n  import("remoteApp/utils")\n*/',
        'const docs = "import(\"remoteApp/utils\")";',
        'const docs = `import("remoteApp/utils")`;',
        '/*\n  import { foo } from "remoteApp/utils";\n*/',
      ];

      for (const code of cases) {
        await expect(transform(code, '/src/app.tsx', true)).resolves.toBeUndefined();
      }
    });
  });

  // ── file extension matching ──────────────────────────────────

  describe('file extensions', () => {
    // Astro scripts end in a virtual `lang.ts`, and the dev entry bootstrap appends its own parameter.
    it.each(['', '&mf-entry-bootstrap'])(
      'processes Astro script ids with suffix "%s"',
      async (suffix) => {
        const id = `/src/index.astro?astro&type=script&index=0&lang.ts${suffix}`;
        const plugin = pluginRemoteNamedExports(OPTIONS);
        const code = 'const mod = await import("remoteApp/widget");';

        expect((plugin.transform as any).filter.id.test(id)).toBe(true);
        expect((await callTransform(plugin, createContext(), code, id))?.code).toContain(
          '__moduleExports'
        );
      }
    );

    for (const ext of ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.mts', '.vue', '.svelte']) {
      it(`processes ${ext} files`, async () => {
        const needsFallback = ext === '.vue' || ext === '.svelte';
        const result = await transform(
          'import { foo } from "remoteApp/utils";',
          `/src/app${ext}`,
          needsFallback
        );
        expect(result).toContain('__moduleExports');
      });
    }

    it('skips .css files', async () => {
      const result = await transform('.remoteApp { color: red }', '/src/styles.css');
      expect(result).toBeUndefined();
    });

    it('skips .json files', async () => {
      const result = await transform('{"remoteApp": true}', '/src/config.json');
      expect(result).toBeUndefined();
    });
  });

  // ── sourcemaps ───────────────────────────────────────────────

  describe('sourcemaps', () => {
    it('returns sourcemap when code is transformed', async () => {
      const plugin = pluginRemoteNamedExports(OPTIONS);
      const ctx = createContext();
      const result = await callTransform(
        plugin,
        ctx,
        'import { foo } from "remoteApp/utils";',
        '/src/app.js'
      );
      expect(result).toBeDefined();
      expect(result.map).toBeDefined();
      expect(result.map.mappings).toBeTruthy();
    });
  });
});
