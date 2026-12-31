import { parseSync } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import {
  findModuleImportDescriptors,
  findModuleImportSources,
  getScannableModuleSource,
  injectEntryScript,
  rewriteEntryScripts,
  sanitizeDevEntryPath,
} from '../htmlEntryUtils';
import { parseModuleRecord } from '../moduleRecord';

vi.mock('../moduleRecord', { spy: true });

const INIT_SRC = '/__mf__virtual/hostAutoInit.js';

describe('findModuleImportSources', () => {
  it('finds static, dynamic, side-effect, and re-export sources', () => {
    expect(
      findModuleImportSources(`
        import { app } from 'remote/App';
        import 'setup';
        export { value } from "remote/value";
        const lazy = import('remote/lazy');
      `)
    ).toEqual(['remote/App', 'remote/value', 'remote/lazy', 'setup']);
  });

  it('ignores import-looking text in comments and strings', () => {
    expect(
      findModuleImportSources(`
        // import { fake } from 'commented';
        const text = "import('string-value')";
        import { real } from 'remote';
      `)
    ).toEqual(['remote']);
  });

  it('ignores type-only imports', () => {
    expect(
      findModuleImportSources(`
        import type { RemoteType } from 'remote/type';
        export type { ExportedType } from 'remote/export-type';
        import { value } from 'remote/runtime';
        const lazy = import('remote/lazy');
      `)
    ).toEqual(['remote/runtime', 'remote/lazy']);
  });

  it('finds a namespace import after a comment mentioning an import', () => {
    expect(
      findModuleImportDescriptors(`
        // Static import of the entry remote.
        import * as remote from 'remote/namespace';
      `)
    ).toEqual([{ kind: 'static', syntax: 'import', source: 'remote/namespace', typeOnly: false }]);
  });
});

describe('findModuleImportDescriptors', () => {
  it('treats an imported runtime binding named type as a value import', () => {
    expect(findModuleImportDescriptors(`import { type as value } from 'remote/value';`)).toEqual([
      { kind: 'static', syntax: 'import', source: 'remote/value', typeOnly: false },
    ]);
  });

  it.each([`import type from 'remote/value';`, `import type, { value } from 'remote/value';`])(
    'treats a default runtime binding named type as a value import',
    (source) => {
      expect(findModuleImportDescriptors(source)).toEqual([
        { kind: 'static', syntax: 'import', source: 'remote/value', typeOnly: false },
      ]);
    }
  );

  it('separates runtime imports from type-only imports', () => {
    expect(
      findModuleImportDescriptors(`
        import type DefaultType from 'remote/default-type';
        import type { RemoteType } from 'remote/type';
        import type * as RemoteTypes from 'remote/namespace-type';
        export type { ExportedType } from 'remote/export-type';
        export { type NamedType } from 'remote/named-type';
        import { value } from 'remote/value';
        import 'remote/side-effect';
        const lazy = import('remote/lazy');
      `)
    ).toEqual([
      { kind: 'static', syntax: 'import', source: 'remote/default-type', typeOnly: true },
      { kind: 'static', syntax: 'import', source: 'remote/type', typeOnly: true },
      { kind: 'static', syntax: 'import', source: 'remote/namespace-type', typeOnly: true },
      { kind: 'static', syntax: 'import', source: 'remote/export-type', typeOnly: true },
      { kind: 'static', syntax: 'import', source: 'remote/named-type', typeOnly: true },
      { kind: 'static', syntax: 'import', source: 'remote/value', typeOnly: false },
      { kind: 'dynamic', syntax: 'import', source: 'remote/lazy', typeOnly: false },
      { kind: 'static', syntax: 'import', source: 'remote/side-effect', typeOnly: false },
    ]);
  });

  it('keeps CommonJS require calls as dynamic descriptors', () => {
    expect(findModuleImportDescriptors(`const value = require('remote/commonjs');`)).toEqual([
      { kind: 'dynamic', syntax: 'require', source: 'remote/commonjs', typeOnly: false },
    ]);
  });

  it('does not let comments change the classification of an import', () => {
    expect(
      findModuleImportDescriptors(`
        import type /* comment */, { value } from 'remote/runtime';
        import { type/* comment */Foo } from 'remote/type';
        import { value } from /* comment */ 'remote/comment-before-source';
      `)
    ).toEqual([
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/runtime',
        typeOnly: false,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/type',
        typeOnly: true,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/comment-before-source',
        typeOnly: false,
      },
    ]);
  });

  it('does not span multiple statements when classifying re-exports', () => {
    expect(
      findModuleImportDescriptors(`
        export type Local = string;
        export { value } from 'remote/value';
        import Legacy = require('remote/legacy');
        import { other } from 'remote/other';
        export * from 'remote/star';
        export * as ns from 'remote/namespace';
        export type * from 'remote/type-star';
      `)
    ).toEqual([
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/value',
        typeOnly: false,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/other',
        typeOnly: false,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/star',
        typeOnly: false,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/namespace',
        typeOnly: false,
      },
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/type-star',
        typeOnly: true,
      },
      {
        kind: 'dynamic',
        syntax: 'require',
        source: 'remote/legacy',
        typeOnly: false,
      },
    ]);
  });

  it('does not invent imports from `from` inside strings or trailing comments', () => {
    expect(
      findModuleImportDescriptors(`
        export const text = " from 'fake-package'";
        export const value = 1; // from 'fake-package'
        export const escaped = 'it\\'s'; import { real } from 'remote/real';
      `)
    ).toEqual([
      {
        kind: 'static',
        syntax: 'import',
        source: 'remote/real',
        typeOnly: false,
      },
    ]);
  });

  it('finds dynamic imports with options or comments before the source', () => {
    expect(
      findModuleImportDescriptors(`
        import('remote/json', { with: { type: 'json' } });
        import /* comment */ ('remote/commented');
      `)
    ).toEqual([
      {
        kind: 'dynamic',
        syntax: 'import',
        source: 'remote/json',
        typeOnly: false,
      },
      {
        kind: 'dynamic',
        syntax: 'import',
        source: 'remote/commented',
        typeOnly: false,
      },
    ]);
  });

  it('finds imports in minified code without whitespace', () => {
    expect(
      findModuleImportDescriptors(
        `import{a}from"remote/a";import*as b from"remote/b";export{c}from"remote/c";export*from"remote/d";import"remote/e";import("remote/f")`
      ).map(({ source }) => source)
    ).toEqual(['remote/a', 'remote/b', 'remote/c', 'remote/d', 'remote/f', 'remote/e']);
  });

  it('ignores member accesses named import or require', () => {
    expect(
      findModuleImportDescriptors(`loader.import('remote/member'); ctx.require('remote/member');`)
    ).toEqual([]);
  });

  it('ignores import-looking text in comments and strings', () => {
    expect(
      findModuleImportDescriptors(`
        // import { fake } from 'remote/comment';
        const text = "import('remote/string')";
        const expression = /import 'remote-import'/;
        import 'remote/real';
      `)
    ).toEqual([{ kind: 'static', syntax: 'import', source: 'remote/real', typeOnly: false }]);
  });
});

describe('getScannableModuleSource', () => {
  it('returns plain modules unchanged', () => {
    const code = `import 'remote/plain';`;
    expect(getScannableModuleSource('/src/entry.ts', code)).toBe(code);
  });

  it.each(['/src/App.vue', '/src/App.svelte', '/src/App.vue?vue&type=script'])(
    'only scans script blocks of %s',
    (id) => {
      const source = getScannableModuleSource(
        id,
        `<template><p>import 'remote/template'</p><!-- import 'remote/html-comment' --></template>
<script setup lang="ts">import { a } from 'remote/setup';</script>
<script>import 'remote/plain';</script>
<style>/* import 'remote/style' */ .x { content: "import 'remote/css'" }</style>`
      );
      expect(findModuleImportSources(source)).toEqual(['remote/setup', 'remote/plain']);
    }
  );

  it('closes a script block at an end tag carrying whitespace or attributes', () => {
    expect(
      findModuleImportSources(
        getScannableModuleSource(
          '/src/App.svelte',
          `<script>import 'remote/a';</script\t\n bar>\n<p>import 'remote/template'</p>\n<script>import 'remote/b';</script >`
        )
      )
    ).toEqual(['remote/a', 'remote/b']);
  });

  it.each([
    ['/src/App.vue', `lang="ts" setup generic="T extends Record<string, unknown>"`],
    ['/src/App.vue', `setup lang='ts' generic='F extends (item: T) => void, T'`],
    ['/src/App.svelte', `lang="ts" generics="T extends Item<string>"`],
  ])('leaves a `>` in a script attribute of %s out of the source: %s', (id, attributes) => {
    const code = `\nimport { a } from 'remote/a';\n`;
    expect(getScannableModuleSource(id, `<script ${attributes}>${code}</script>`)).toBe(code);
  });

  it('returns nothing for a component without script blocks', () => {
    expect(getScannableModuleSource('/src/App.vue', `<template><p>import 'x'</p></template>`)).toBe(
      ''
    );
  });
});

describe('rewriteEntryScripts', () => {
  it.each([
    ['classic script with data-type', '<script data-type="module" src="/ignored.js"></script>'],
    ['HTML comment', '<!-- <script type="module" src="/ignored.js"></script> -->'],
    ['template content', '<template><script type=module src=/ignored.js></script></template>'],
    ['noscript content', '<noscript><script type=module src=/ignored.js></script></noscript>'],
    ['inline script text', '<script>x = "<script type=module src=/ignored.js>"</script>'],
    ['escaped script text', '<script><!--<script></script><script type=module src=/ignored.js>'],
    ['textarea content', '<textarea><script type=module src=/ignored.js></script></textarea>'],
    ['title content', '<title><script type=module src=/ignored.js></script></title>'],
    ['plaintext content', '<plaintext><script type=module src=/ignored.js></script>'],
    ['a nested template', '<template><template></template><script type=module src=/i.js>'],
    ['an unterminated attribute', '<div title="x><script type=module src=/ignored.js></script>'],
    ['a processing instruction', '<?php <script type=module src=/ignored.js></script> ?>'],
    ['an SVG script', '<svg><script type=module src=/ignored.js></script></svg>'],
  ])('does not treat %s as an entry script', (_name, html) => {
    const proxy = vi.fn(() => '/proxy.js');
    expect(rewriteEntryScripts(html, proxy)).toBe(html);
    expect(proxy).not.toHaveBeenCalled();
  });

  it.each([
    [
      '<script type="module" data-src="/lazy.js" src="/a.js" defer></script>',
      '<script type="module" data-src="/lazy.js" src="/proxy.js" defer></script>',
      '/a.js',
    ],
    [
      '<script type=module src=/a.js?v=1></script>',
      '<script type=module src="/proxy.js"></script>',
      '/a.js?v=1',
    ],
    [
      '<SCRIPT TYPE = "Module" SRC = "/a.js" data-label="A > B"></SCRIPT>',
      '<SCRIPT TYPE = "Module" src="/proxy.js" data-label="A > B"></SCRIPT>',
      '/a.js',
    ],
    [
      '<script data-label="A > B vite-ignore here" type="module" src="/a.js"></script>',
      '<script data-label="A > B vite-ignore here" type="module" src="/proxy.js"></script>',
      '/a.js',
    ],
    [
      '<script type=module src="/a.js?v=1&amp;lang=en"></script>',
      '<script type=module src="/proxy.js"></script>',
      '/a.js?v=1&lang=en',
    ],
  ])('rewrites only the parsed src attribute in %s', (html, expected, src) => {
    const proxy = vi.fn(() => '/proxy.js');
    expect(rewriteEntryScripts(html, proxy)).toBe(expected);
    expect(proxy).toHaveBeenCalledExactlyOnceWith(src);
  });

  it.each([
    '<!-->',
    '<!--->',
    '<!-- a --!>',
    '<!doctype html><?xml version="1.0"?></ x>',
    '<script><!--<script></script>--></script>',
    '<template><p></template>',
    '<textarea><!--</textarea>',
    '</title><div title="a>b" data-a=\'<template>\'>',
    '<svg><style/><title/><![CDATA[<template>]]></svg>',
    '<svg><foreignObject>',
    '<math><annotation-xml encoding="text/html">',
    '<svg><style><p>',
  ])('finds the entry after %s', (prefix) => {
    const proxy = vi.fn(() => '/proxy.js');
    expect(rewriteEntryScripts(prefix + '<script type=module src=/a.js></script>', proxy)).toBe(
      prefix + '<script type=module src="/proxy.js"></script>'
    );
    expect(proxy).toHaveBeenCalledExactlyOnceWith('/a.js');
  });

  it('decodes character references in type and src', () => {
    const proxy = vi.fn(() => '/proxy.js');
    expect(
      rewriteEntryScripts('<script type="&#109;odule" src="/a&#x2e;js?a&amp&lt=1"></script>', proxy)
    ).toBe('<script type="&#109;odule" src="/proxy.js"></script>');
    expect(proxy).toHaveBeenCalledExactlyOnceWith('/a.js?a&&lt=1');
  });

  it('still finds the entry after comment-like text in a real inline script', () => {
    const inline = '<script>const marker = "<!--";</script>';
    const html = inline + '<script type="module" src="/a.js"></script>';
    const proxy = vi.fn(() => '/proxy.js');
    expect(rewriteEntryScripts(html, proxy)).toBe(
      inline + '<script type="module" src="/proxy.js"></script>'
    );
    expect(proxy).toHaveBeenCalledExactlyOnceWith('/a.js');
  });

  it('keeps the first duplicate attribute, as parsed by a browser', () => {
    const html = '<script type=module src="/a.js" src="/ignored.js"></script>';
    const proxy = vi.fn(() => '/proxy.js');
    expect(rewriteEntryScripts(html, proxy)).toBe(
      '<script type=module src="/proxy.js" src="/ignored.js"></script>'
    );
    expect(proxy).toHaveBeenCalledExactlyOnceWith('/a.js');
  });

  it('writes a valid quoted HTML attribute for the proxy URL', () => {
    const html = '<script type=module src="/a.js"></script>';
    expect(rewriteEntryScripts(html, () => '/proxy.js?v=1&language=en')).toBe(
      '<script type=module src="/proxy.js?v=1&amp;language=en"></script>'
    );
  });

  it('rewrites a module script tag to a proxy src', () => {
    const html = '<html><body><script type="module" src="/src/main.js"></script></body></html>';
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain(`<script type="module" src="/proxy?entry=%2Fsrc%2Fmain.js"></script>`);
  });

  it('preserves @vite/client script tag', () => {
    const html =
      '<head><script type="module" src="/@vite/client"></script></head>' +
      '<body><script type="module" src="/src/main.js"></script></body>';
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain('src="/@vite/client"');
    expect(result).toContain(`src="/proxy?entry=%2Fsrc%2Fmain.js"`);
  });

  it.each([
    '<script type="module" src="/external/external.js" vite-ignore></script>',
    '<script vite-ignore="" src="/external/external.js" type="module"></script>',
  ])('preserves vite-ignore script tags', (script) => {
    const result = rewriteEntryScripts(script, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toBe(script);
  });

  it('does not confuse similarly named attributes with vite-ignore', () => {
    const html = '<script type="module" src="/src/main.js" data-vite-ignore="true"></script>';
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain('src="/proxy?entry=%2Fsrc%2Fmain.js"');
  });

  it('handles multiple entry scripts', () => {
    const html =
      '<body>' +
      '<script type="module" src="/src/app1.js"></script>' +
      '<script type="module" src="/src/app2.js"></script>' +
      '</body>';
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain(`src="/proxy?entry=%2Fsrc%2Fapp1.js"`);
    expect(result).toContain(`src="/proxy?entry=%2Fsrc%2Fapp2.js"`);
  });

  it('skips inline module scripts without src attribute', () => {
    const html =
      '<head><script type="module" src="/@vite/client"></script></head>' +
      '<body><script type="module">console.log("inline")</script>' +
      '<script type="module" src="/src/main.js"></script></body>';
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain('<script type="module">console.log("inline")</script>');
    expect(result).toContain(`src="/proxy?entry=%2Fsrc%2Fmain.js"`);
    expect(result).toContain('src="/@vite/client"');
  });

  it('returns html unchanged when no entry scripts exist', () => {
    const html = '<html><head></head><body></body></html>';
    expect(rewriteEntryScripts(html, (src) => src)).toBe(html);
  });

  it('handles single-quoted src attributes', () => {
    const html = "<body><script type='module' src='/src/main.js'></script></body>";
    const result = rewriteEntryScripts(html, (src) => `/proxy?entry=${encodeURIComponent(src)}`);
    expect(result).toContain(`src="/proxy?entry=%2Fsrc%2Fmain.js"`);
  });
});

describe('injectEntryScript', () => {
  it('falls back to separate script tag when no entry scripts exist', () => {
    const html = '<html><head></head><body></body></html>';
    const result = injectEntryScript(html, INIT_SRC);
    expect(result).toContain(
      `<head><script type="module" src="/__mf__virtual/hostAutoInit.js"></script>`
    );
  });

  it.each(['<head lang="en">', '<HEAD>', '<head data-capo>'])(
    'injects into a non-exact head tag (%s)',
    (headTag) => {
      const html = `<html>${headTag}</head><body></body></html>`;
      const result = injectEntryScript(html, INIT_SRC);
      expect(result).toContain(
        `${headTag}<script type="module" src="/__mf__virtual/hostAutoInit.js"></script>`
      );
    }
  );

  it('does not treat a header element as a head tag', () => {
    const html = '<html><header></header><body></body></html>';
    expect(injectEntryScript(html, INIT_SRC)).toBe(html);
  });
});

describe('sanitizeDevEntryPath', () => {
  it('returns path unchanged when no protocol prefix', () => {
    expect(sanitizeDevEntryPath('/src/main.js')).toBe('/src/main.js');
  });

  it('passes through paths without backslashes', () => {
    expect(sanitizeDevEntryPath('/node_modules/__mf__virtual/init.js')).toBe(
      '/node_modules/__mf__virtual/init.js'
    );
  });

  it('converts backslashes to forward slashes', () => {
    expect(sanitizeDevEntryPath('/node_modules\\__mf__virtual\\init.js')).toBe(
      '/node_modules/__mf__virtual/init.js'
    );
  });
});

describe('module record and text scan', () => {
  it.each([
    `import a, { b, type C } from './mixed'; import * as d from './namespace';`,
    `import type { A } from './type'; import { type B, type C } from './inline-types';`,
    `import type {} from './augmentation';`,
    `import { type } from './type-binding'; import type from './default-type';`,
    `import './side-effect'; import {} from './empty'; import{x}from'./minified';`,
    `export { a } from './a'; export * from './star'; export * as ns from './ns';`,
    `export type { A } from './type'; export { type B } from './inline'; export const local = 1;`,
    `import { a } from './imported'; export { a };`,
    `const lazy = () => import(/* chunk */ './lazy'); import(variable); import(\`./template\`);`,
    `const text = "import './string'"; const pattern = /import '\\.\\/regex'/; export { text };`,
    `const legacy = require('./cjs'); import './mixed-with-cjs';`,
    `const cast = <T>value; import { angle } from './type-assertion';`,
  ])('agree on %s', (code) => {
    const recorded = findModuleImportDescriptors(code);
    vi.mocked(parseModuleRecord).mockReturnValueOnce(undefined);

    expect(recorded).toEqual(findModuleImportDescriptors(code));
  });

  it.runIf(parseSync)('does not report type-level import() as a runtime import', () => {
    expect(findModuleImportDescriptors(`type Widget = typeof import('remote/Widget');`)).toEqual(
      []
    );
  });
});
