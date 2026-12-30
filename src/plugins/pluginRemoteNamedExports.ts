/**
 * Transforms consumer-side imports of remote modules so that named exports
 * are accessible even when the bundler does not support syntheticNamedExports
 * (Rolldown / Vite 8+).
 *
 * The remote proxy module exports:
 *   export const __moduleExports = exportModule;   // full namespace
 *   export default exportModule.default ?? exportModule;  // unwrapped default
 *
 * This plugin rewrites consumer code:
 *   import { foo } from "remote/xxx"
 *     → import { __moduleExports as ns, __mf_remote_pending as pending } from "remote/xxx";
 *       let foo; if ("foo" in ns) foo = ns.foo; pending.then(() => { foo = ns.foo });
 *
 *   import("remote/xxx")
 *     → Promise.resolve(import("remote/xxx")).then(…)  // spreads __moduleExports into namespace
 *
 *   import("./page")  // loaded-first, when ./page's static graph imports remote/xxx
 *     → Promise.all([import("remote/xxx").then(…pending)]).then(() => import("./page"))
 *
 * NOTE: `export * from "remote/xxx"` is not supported — Rolldown cannot
 * statically resolve the set of exported names from a federated remote at
 * build time.  Use explicit named re-exports instead.
 */
import type { ViteConfig, VitePlugin } from '../utils/viteTypes';
import { markNotCacheable, restoreCachedModules } from '../utils/persistentCache';
import { createCodePositionMap } from '../utils/codePositionMap';
import { CodeRewriter, type SourceMapLike } from '../utils/codeRewriter';
import { findModuleImportDescriptors } from '../utils/htmlEntryUtils';
import { isRemoteSpecifier } from '../utils/hostProvidesAllShared';
import { getInstalledPackageEntry } from '../utils/packageUtils';
import { isNodeModulePath } from '../utils/pathNormalization';
import { escapeRegExp } from '../utils/regexEscape';
import { isServerBuildContext } from '../utils/remoteConsumerTarget';
import {
  collectRemoteDependencies,
  type RemoteDependencyCache,
  type ResolveContext,
} from '../utils/remoteDependencies';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import {
  LOAD_REMOTE_TAG,
  LOAD_SHARE_TAG,
  addUsedRemote,
  getRemoteImportCode,
  markDynamicRemote,
  markStaticRemote,
} from '../virtualModules';
import { getFederationScopeKey } from '../virtualModules/virtualModuleScope';
import { reactAdapter } from './hmr/react';

const JS_EXTENSIONS_RE = /\.(?:[mc]?[jt]sx?|vue|svelte)(?:[?&]|$)/;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(/;

// ── Normalized import descriptors ─────────────────────────────────

interface ImportRange {
  source: string;
  start: number;
  end: number;
}

interface StaticImportInfo extends ImportRange {
  kind: 'static';
  named: Array<ParsedNamedSpecifier<'import'>>;
  defaultLocal?: string;
  namespaceLocal?: string;
}

interface ReexportInfo extends ImportRange {
  kind: 'reexport';
  specifiers: Array<ParsedNamedSpecifier<'export'>>;
}

interface ExportAllInfo extends ImportRange {
  kind: 'export-all';
}

interface DynamicImportInfo extends ImportRange {
  kind: 'dynamic';
  originalText: string;
}

// A local `import()` whose target statically imports remotes. Under loaded-first nothing
// else waits for those remotes, so the target would evaluate with their named bindings
// still undefined unless it is loaded only after they are ready.
interface LocalDynamicImportInfo extends ImportRange {
  kind: 'local-dynamic';
  originalText: string;
  remotes: string[];
}

type ImportInfo =
  | StaticImportInfo
  | ReexportInfo
  | ExportAllInfo
  | DynamicImportInfo
  | LocalDynamicImportInfo;
type NamedSpecifierKind = 'import' | 'export';
type ParsedNamedSpecifier<T extends NamedSpecifierKind> = T extends 'import'
  ? { imported: string; local: string }
  : { local: string; exported: string };

interface WalkContext {
  skip(): void;
}

interface WalkVisitor {
  enter(this: WalkContext, node: any): void;
}

function isAstNode(value: unknown): value is { type: string; [key: string]: unknown } {
  return (
    !!value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string'
  );
}

function walkAST(root: unknown, visitor: WalkVisitor): void {
  const seen = new WeakSet<object>();

  function visit(node: unknown): void {
    if (!isAstNode(node)) return;
    if (seen.has(node)) return;
    seen.add(node);

    let skipped = false;
    const context = {
      skip() {
        skipped = true;
      },
    } satisfies WalkContext;

    visitor.enter.call(context, node);
    if (skipped) return;

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else {
        visit(value);
      }
    }
  }

  visit(root);
}

// ── Shared rewrite logic ──────────────────────────────────────────

function parseNamedSpecifiers<T extends NamedSpecifierKind>(
  specifiersRaw: string,
  kind: T
): Array<ParsedNamedSpecifier<T>> {
  return specifiersRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('type '))
    .map((s) => {
      const asMatch = s.match(/^(\w+)\s+as\s+(\w+)$/);
      const sourceName = asMatch ? asMatch[1] : s;
      const targetName = asMatch ? asMatch[2] : s;
      return (
        kind === 'import'
          ? { imported: sourceName, local: targetName }
          : { local: sourceName, exported: targetName }
      ) as ParsedNamedSpecifier<T>;
    });
}

function wrapDynamicImport(original: string): string {
  // Vite 5.3 to 6 rewrites `const { x } = await import(…)` to load only `x`, even when `.then()`
  // follows, and Vite 7 does when whitespace separates them. Keep `import(` away from `await`.
  return (
    `Promise.resolve(${original}).then(function(__mf_m__) {\n` +
    `  var __mf_pending__ = __mf_m__ && __mf_m__.__mf_remote_pending;\n` +
    `  var __mf_ready__ = __mf_pending__ && typeof __mf_pending__.then === "function"\n` +
    `    ? __mf_pending__.then(function(__mf_resolved__) { return __mf_resolved__ || __mf_m__; })\n` +
    `    : Promise.resolve(__mf_m__);\n` +
    `  return __mf_ready__.then(function(__mf_m__) {\n` +
    `  if (!__mf_m__ || !__mf_m__.__moduleExports) {\n` +
    `    if (__mf_m__ && __mf_m__.default && typeof __mf_m__.default === "object" && __mf_m__.default.__esModule) {\n` +
    `      var __mf_nested_e__ = __mf_m__.default;\n` +
    `      var __mf_nested_ns__ = Object.create(null);\n` +
    `      Object.defineProperty(__mf_nested_ns__, Symbol.toStringTag, { value: "Module" });\n` +
    `      Object.keys(__mf_nested_e__).forEach(function(k) { if (k !== "__esModule") __mf_nested_ns__[k] = __mf_nested_e__[k] });\n` +
    `      if ("default" in __mf_nested_e__) __mf_nested_ns__.default = __mf_nested_e__.default;\n` +
    `      return __mf_nested_ns__;\n` +
    `    }\n` +
    `    var __mf_flat_ns__ = Object.create(null);\n` +
    `    Object.defineProperty(__mf_flat_ns__, Symbol.toStringTag, { value: "Module" });\n` +
    `    var __mf_src__ = __mf_m__;\n` +
    `    if (__mf_src__ && __mf_src__.default && typeof __mf_src__.default === "object" && __mf_src__.default.__esModule) __mf_src__ = __mf_src__.default;\n` +
    `    if (__mf_src__) {\n` +
    `      Object.keys(__mf_src__).forEach(function(k) { if (k !== "__esModule") __mf_flat_ns__[k] = __mf_src__[k]; });\n` +
    `      __mf_flat_ns__.default = "default" in __mf_src__ ? __mf_src__.default : __mf_src__;\n` +
    `    }\n` +
    `    return __mf_flat_ns__;\n` +
    `  }\n` +
    `  var __mf_ns__ = Object.create(null);\n` +
    `  Object.defineProperty(__mf_ns__, Symbol.toStringTag, { value: "Module" });\n` +
    `  var __mf_e__ = __mf_m__.__moduleExports;\n` +
    `  if (__mf_e__ && __mf_e__.default && typeof __mf_e__.default === "object" && __mf_e__.default.__esModule) __mf_e__ = __mf_e__.default;\n` +
    `  Object.keys(__mf_e__).forEach(function(k) { if (k !== "__esModule") __mf_ns__[k] = __mf_e__[k] });\n` +
    `  if ("default" in __mf_e__) __mf_ns__.default = __mf_e__.default;\n` +
    `  else if ("default" in __mf_m__) __mf_ns__.default = __mf_m__.default;\n` +
    `  return __mf_ns__;\n` +
    `  });\n` +
    `})`
  );
}

/**
 * React Refresh reloads the page when a module exports anything but components. Its ignore
 * hook is a single page-wide function, so keep the one a framework (React Router) installed.
 */
const IGNORE_PENDING_EXPORT_IN_REACT_REFRESH = `
if (typeof window !== "undefined" && !window.__getReactRefreshIgnoredExports?.__mf) {
  const __mfIgnoredExports = window.__getReactRefreshIgnoredExports;
  window.__getReactRefreshIgnoredExports = Object.assign(
    (module) => [...(__mfIgnoredExports?.(module) ?? []), "__mf_remote_dependency_pending"],
    { __mf: true }
  );
}`;

function applyRewrites(
  code: string,
  imports: ImportInfo[],
  id: string,
  sourcemap: boolean,
  usesReactRefresh: boolean,
  getImportCode?: (source: string) => string
): { code: string; map: SourceMapLike | null } | undefined {
  if (imports.length === 0) return;

  const ms = new CodeRewriter(code);
  let changed = false;
  // Per-file counter — deterministic regardless of file processing order. It continues after the
  // names of another federation instance that already rewrote this file.
  let counter = Math.max(
    0,
    ...Array.from(code.matchAll(/\b__mf_(?:ns|re)_(\d+)/g), (match) => Number(match[1]) + 1)
  );
  const dependencyPendingIds: string[] = [];

  for (const imp of imports) {
    switch (imp.kind) {
      case 'static': {
        const src = JSON.stringify(imp.source);

        if (imp.namespaceLocal && !imp.defaultLocal && imp.named.length === 0) {
          const pendingId = `${imp.namespaceLocal}__mf_pending`;
          dependencyPendingIds.push(pendingId);
          // import * as ns from "remote/xxx"
          ms.overwrite(
            imp.start,
            imp.end,
            `import { __moduleExports as ${imp.namespaceLocal}, __mf_remote_pending as ${pendingId} } from ${src};`
          );
        } else {
          const nsId = `__mf_ns_${counter++}`;
          const pendingId = `${nsId}_pending`;
          dependencyPendingIds.push(pendingId);
          const importParts: string[] = [];

          if (imp.defaultLocal) importParts.push(`default as ${imp.defaultLocal}`);
          importParts.push(`__moduleExports as ${nsId}`);
          importParts.push(`__mf_remote_pending as ${pendingId}`);

          let rewrite = `import { ${importParts.join(', ')} } from ${src};`;
          if (imp.named.length > 0) {
            const declarations = imp.named.map((s) => `let ${s.local};`).join('\n');
            const initializers = imp.named
              .map(
                (s) =>
                  `if (${JSON.stringify(s.imported)} in ${nsId}) {\n${s.local} = ${nsId}[${JSON.stringify(s.imported)}];\n}`
              )
              .join('\n');
            const assignments = imp.named
              .map((s) => `${s.local} = ${nsId}[${JSON.stringify(s.imported)}];`)
              .join('\n');
            rewrite += `\n${declarations}\n${initializers}\n${pendingId}.then(() => {\n${assignments}\n});`;
          }

          ms.overwrite(imp.start, imp.end, rewrite);
        }
        changed = true;
        break;
      }

      case 'reexport': {
        const src = JSON.stringify(imp.source);
        const nsId = `__mf_ns_${counter++}`;
        const pendingId = `${nsId}_pending`;
        dependencyPendingIds.push(pendingId);

        const vars = imp.specifiers.map((s) => {
          const tmp = `__mf_re_${counter++}`;
          return { ...s, tmp };
        });

        const importLine = `import { __moduleExports as ${nsId}, __mf_remote_pending as ${pendingId} } from ${src};`;
        const varLines = vars.map((v) => `let ${v.tmp};`).join('\n');
        const initializers = vars
          .map(
            (v) =>
              `if (${JSON.stringify(v.local)} in ${nsId}) {\n${v.tmp} = ${nsId}[${JSON.stringify(v.local)}];\n}`
          )
          .join('\n');
        const assignLines = vars
          .map((v) => `${v.tmp} = ${nsId}[${JSON.stringify(v.local)}];`)
          .join('\n');
        const syncLine = `${pendingId}.then(() => {\n${assignLines}\n});`;
        const exportLine = `export { ${vars.map((v) => `${v.tmp} as ${v.exported}`).join(', ')} };`;

        ms.overwrite(
          imp.start,
          imp.end,
          `${importLine}\n${varLines}\n${initializers}\n${syncLine}\n${exportLine}`
        );
        changed = true;
        break;
      }

      case 'export-all': {
        console.warn(
          `[module-federation] "export * from '${imp.source}'" is not supported ` +
            `with Rolldown — use explicit named re-exports instead. (${id})`
        );
        break;
      }

      case 'dynamic': {
        ms.overwrite(
          imp.start,
          imp.end,
          wrapDynamicImport(
            getImportCode && !imp.source.includes(LOAD_REMOTE_TAG)
              ? getImportCode(imp.source)
              : imp.originalText
          )
        );
        changed = true;
        break;
      }

      case 'local-dynamic': {
        if (imp.remotes.length === 0) break;
        const ready = imp.remotes.map(
          (remote) =>
            `import(${JSON.stringify(remote)}).then(function(__mf_m__) { return __mf_m__.__mf_remote_pending; })`
        );
        ms.overwrite(
          imp.start,
          imp.end,
          `Promise.all([${ready.join(', ')}]).then(function() { return ${imp.originalText}; })`
        );
        changed = true;
        break;
      }
    }
  }

  if (!changed) return;
  if (dependencyPendingIds.length > 0) {
    const pendingIds = dependencyPendingIds.join(', ');
    // A module can export the name only once, so extend the list of an earlier instance.
    const existing = /\bexport const __mf_remote_dependency_pending = Promise\.all\(\[/.exec(code);
    const end = existing ? existing.index + existing[0].length : code.length;
    ms.overwrite(
      end,
      end,
      existing
        ? `${pendingIds}, `
        : `\nexport const __mf_remote_dependency_pending = Promise.all([${pendingIds}]);${usesReactRefresh ? IGNORE_PENDING_EXPORT_IN_REACT_REFRESH : ''}`
    );
  }
  return {
    code: ms.toString(),
    map: sourcemap ? ms.generateMap(id) : null,
  };
}

// ── AST-based collection ──────────────────────────────────────────

async function collectFromAST(
  ast: any,
  code: string,
  isRemoteImport: (source: string) => boolean,
  collectLocalDynamic: boolean
): Promise<ImportInfo[]> {
  const result: ImportInfo[] = [];

  walkAST(ast, {
    enter(node: any) {
      // ── static imports ──────────────────────────────────────
      if (node.type === 'ImportDeclaration' && node.source?.value) {
        if (!isRemoteImport(node.source.value)) return;

        const specifiers = node.specifiers || [];
        // Filter out inline type-only specifiers (e.g. `import { type Foo, bar }`)
        // to guard against parsers that support TypeScript syntax.
        const named = specifiers
          .filter((s: any) => s.type === 'ImportSpecifier' && s.importKind !== 'type')
          .map((s: any) => ({
            imported: s.imported.name ?? s.imported.value,
            local: s.local.name,
          }));
        const defaultSpec = specifiers.find((s: any) => s.type === 'ImportDefaultSpecifier');
        const nsSpec = specifiers.find((s: any) => s.type === 'ImportNamespaceSpecifier');

        // default-only → already works, skip
        if (named.length === 0 && !nsSpec) return;

        result.push({
          kind: 'static',
          source: node.source.value,
          start: node.start,
          end: node.end,
          named,
          defaultLocal: defaultSpec?.local.name,
          namespaceLocal: nsSpec?.local.name,
        });
      }

      // ── re-exports: export { foo } from "remote/xxx" ──────
      if (
        node.type === 'ExportNamedDeclaration' &&
        node.source?.value &&
        isRemoteImport(node.source.value)
      ) {
        const specifiers = (node.specifiers || [])
          .filter((s: any) => s.exportKind !== 'type')
          .map((s: any) => ({
            local: s.local.name ?? s.local.value,
            exported: s.exported.name ?? s.exported.value,
          }));

        if (specifiers.length === 0) return;

        result.push({
          kind: 'reexport',
          source: node.source.value,
          start: node.start,
          end: node.end,
          specifiers,
        });
      }

      // ── export * from "remote/xxx" (unsupported) ──────────
      if (
        node.type === 'ExportAllDeclaration' &&
        node.source?.value &&
        isRemoteImport(node.source.value)
      ) {
        this.skip();
        result.push({
          kind: 'export-all',
          source: node.source.value,
          start: node.start,
          end: node.end,
        });
      }

      // ── dynamic imports: import("remote/xxx") ─────────────
      if (node.type === 'ImportExpression') {
        const source = node.source;

        if (
          source.type !== 'Literal' &&
          source.type !== 'StringLiteral' &&
          source.type !== 'TemplateLiteral'
        )
          return;

        const value =
          source.type === 'TemplateLiteral'
            ? source.quasis?.length === 1
              ? source.quasis[0].value?.cooked
              : undefined
            : source.value;

        if (!value) return;
        const originalText = code.slice(node.start, node.end);
        if (isRemoteImport(value)) {
          result.push({
            kind: 'dynamic',
            source: value,
            start: node.start,
            end: node.end,
            originalText,
          });
        } else if (collectLocalDynamic) {
          result.push({
            kind: 'local-dynamic',
            source: value,
            start: node.start,
            end: node.end,
            originalText,
            remotes: [],
          });
        }
      }
    },
  });

  return result;
}

// ── Regex fallback collection ─────────────────────────────────────
//
// NOTE: Specifier parsing uses regex (e.g. /\{([^}]*)\}/ and .split(','))
// which does not handle exotic specifiers like string literals
// (`export { foo as "bar-baz" }`).  This is acceptable because federated
// remote module names are always valid JS identifiers.

function collectFromRegex(
  code: string,
  isRemoteImport: (source: string) => boolean,
  collectLocalDynamic: boolean
): ImportInfo[] | undefined {
  const result: ImportInfo[] = [];
  const codePositions = createCodePositionMap(code);

  const importAttributes = String.raw`(?:\s+(?:with|assert)\s+\{[^;]*\})?`;
  const staticRe = new RegExp(
    String.raw`^\s*import\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2${importAttributes}\s*;?`,
    'gm'
  );
  for (const match of code.matchAll(staticRe)) {
    const [full, specifiersPartRaw, , source] = match;
    if (!codePositions[match.index]) continue;
    if (!isRemoteImport(source)) continue;

    const specifiersPart = specifiersPartRaw.trim();
    if (/^type\s/.test(specifiersPart)) continue;

    const nsMatch = specifiersPart.match(/^\*\s+as\s+(\w+)$/);
    if (nsMatch) {
      result.push({
        kind: 'static',
        source,
        start: match.index,
        end: match.index + full.length,
        named: [],
        namespaceLocal: nsMatch[1],
      });
      continue;
    }

    const braceMatch = specifiersPart.match(/\{([^}]*)\}/);
    if (!braceMatch) continue;

    const named = parseNamedSpecifiers(braceMatch[1], 'import');
    if (named.length === 0) continue;

    const defaultMatch = specifiersPart.match(/^(\w+)\s*,/);

    result.push({
      kind: 'static',
      source,
      start: match.index,
      end: match.index + full.length,
      named,
      defaultLocal: defaultMatch?.[1],
    });
  }

  const reexportRe = new RegExp(
    String.raw`^\s*export\s+\{([\s\S]*?)\}\s+from\s+(['"])([^'"]+)\2${importAttributes}\s*;?`,
    'gm'
  );
  for (const match of code.matchAll(reexportRe)) {
    const [full, specifiersRaw, , source] = match;
    if (!codePositions[match.index]) continue;
    if (!isRemoteImport(source)) continue;

    const specifiers = parseNamedSpecifiers(specifiersRaw, 'export');
    if (specifiers.length === 0) continue;

    result.push({
      kind: 'reexport',
      source,
      start: match.index,
      end: match.index + full.length,
      specifiers,
    });
  }

  const exportAllRe = new RegExp(
    String.raw`^\s*export\s+\*\s+from\s+(['"])([^'"]+)\1${importAttributes}\s*;?`,
    'gm'
  );
  for (const match of code.matchAll(exportAllRe)) {
    const [full, , source] = match;
    if (!codePositions[match.index]) continue;
    if (!isRemoteImport(source)) continue;

    result.push({
      kind: 'export-all',
      source,
      start: match.index,
      end: match.index + full.length,
    });
  }

  const dynamicRe = /import\(\s*(?:\/\*[\s\S]*?\*\/\s*)?(['"])([^'"]+)\1\s*\)/g;
  for (const match of code.matchAll(dynamicRe)) {
    const [full, , source] = match;
    if (!codePositions[match.index]) continue;
    const position = { source, start: match.index, end: match.index + full.length };
    if (isRemoteImport(source)) {
      result.push({ kind: 'dynamic', ...position, originalText: full });
    } else if (collectLocalDynamic) {
      result.push({ kind: 'local-dynamic', ...position, originalText: full, remotes: [] });
    }
  }

  return result.length > 0 ? result : undefined;
}

interface RemoteUsage {
  static: string[];
  dynamic: string[];
}

// ── Plugin factory ────────────────────────────────────────────────

export function pluginRemoteNamedExports(options: NormalizedModuleFederationOptions): VitePlugin {
  const remoteNames = Object.keys(options.remotes);
  // A name such as `cart` is also part of ordinary identifiers, so match whole specifiers.
  const remoteSpecifiers = remoteNames.map(
    (name) => new RegExp(`['"\`]${escapeRegExp(name)}['"\`/]|${LOAD_REMOTE_TAG}`)
  );
  const waitsAtDynamicImports = options.shareStrategy === 'loaded-first';
  let remoteDependencyCache: RemoteDependencyCache = new Map();
  let root = process.cwd();
  let viteConfig: ViteConfig;
  let usesReactRefresh = false;

  function isRemoteImport(source: string, importerId: string): boolean {
    return (
      remoteNames.some((name) => {
        if (source.startsWith(name + '/')) return true;
        if (source !== name) return false;
        // Mirror pluginProxyRemotes: a bare remote name inside node_modules only
        // resolves to a real package when one with that name is installed.
        return !isNodeModulePath(importerId) || !getInstalledPackageEntry(source, { cwd: root });
      }) || source.includes(LOAD_REMOTE_TAG)
    );
  }

  const usageMetaKey = `module-federation:remotes:${getFederationScopeKey(options)}`;
  function markRemotes(usage: RemoteUsage) {
    for (const source of usage.static) markStaticRemote(source, options);
    for (const source of usage.dynamic) {
      const remoteName = remoteNames.find((name) => isRemoteSpecifier(source, [name]));
      if (remoteName) addUsedRemote(remoteName, source, options);
      markDynamicRemote(source, options);
    }
  }

  return {
    name: 'module-federation-remote-named-exports',
    enforce: 'post',
    configResolved(config) {
      viteConfig = config;
      usesReactRefresh =
        config.command === 'serve' &&
        config.plugins.some(({ name }) => reactAdapter.pluginNames.includes(name));
      root = config.root || process.cwd();
    },
    watchChange() {
      remoteDependencyCache = new Map();
    },
    options(inputOptions) {
      return restoreCachedModules(inputOptions, ({ meta }) => {
        const usage: RemoteUsage | undefined = meta[usageMetaKey];
        if (usage) markRemotes(usage);
      });
    },
    transform: {
      cache: true,
      filter: {
        id: JS_EXTENSIONS_RE,
        code: waitsAtDynamicImports ? [...remoteSpecifiers, DYNAMIC_IMPORT_RE] : remoteSpecifiers,
      },
      async handler(code, id) {
        if (remoteNames.length === 0) return;
        // Skip federation internal modules
        if (id.includes(LOAD_REMOTE_TAG) || id.includes(LOAD_SHARE_TAG)) return;
        // Only process JS-like files to avoid parsing CSS/JSON/etc.
        if (!JS_EXTENSIONS_RE.test(id)) return;
        const collectLocalDynamic =
          waitsAtDynamicImports && !isNodeModulePath(id) && DYNAMIC_IMPORT_RE.test(code);
        // Quick bail-out: does the source mention any remote specifier?
        if (!collectLocalDynamic && !remoteSpecifiers.some((re) => re.test(code))) return;
        const descriptors = findModuleImportDescriptors(code);
        // Leave specifiers another plugin resolved elsewhere (e.g. a `pre` stub) untouched.
        const resolvedElsewhere = new Set<string>();
        for (const source of new Set(descriptors.map((d) => d.source))) {
          if (source.includes(LOAD_REMOTE_TAG) || !isRemoteImport(source, id)) continue;
          const resolved = await this.resolve(source, id);
          if (resolved && !resolved.id.includes(LOAD_REMOTE_TAG)) resolvedElsewhere.add(source);
        }
        const matchesRemoteImport = (source: string) =>
          !resolvedElsewhere.has(source) && isRemoteImport(source, id);
        const usage: RemoteUsage = { static: [], dynamic: [] };
        for (const { kind, source, typeOnly } of descriptors) {
          if (kind === 'static' && !typeOnly && matchesRemoteImport(source)) {
            usage.static.push(source);
          }
        }
        const withUsage = <T extends object>(result?: T) => {
          if (usage.static.length + usage.dynamic.length === 0) return result;
          markRemotes(usage);
          return { ...result, meta: { [usageMetaKey]: usage } };
        };

        let imports: ImportInfo[] | undefined;

        try {
          const ast = this.parse(code);
          imports = await collectFromAST(ast, code, matchesRemoteImport, collectLocalDynamic);
        } catch {
          if ((id.includes('.vue') || id.includes('.svelte')) && /^\s*</.test(code))
            return withUsage();
          // this.parse() delegates to acorn which does not support TypeScript
          // syntax (import type, interfaces, generics, etc.). Fall back to a
          // targeted scanner so TS/TSX consumer files are still transformed.
          imports = collectFromRegex(code, matchesRemoteImport, collectLocalDynamic);
        }

        if (!imports) return withUsage();
        for (const localImport of imports) {
          if (localImport.kind !== 'local-dynamic') continue;
          markNotCacheable(this);
          let resolved: Awaited<ReturnType<ResolveContext['resolve']>>;
          try {
            resolved = await this.resolve(localImport.source, id);
          } catch {
            continue;
          }
          if (!resolved?.id) continue;
          localImport.remotes = await collectRemoteDependencies(
            this,
            resolved.id,
            (source) => isRemoteSpecifier(source, remoteNames),
            { followDynamicImports: false, cache: remoteDependencyCache }
          );
        }
        for (const remoteImport of imports) {
          if (remoteImport.kind === 'dynamic') usage.dynamic.push(remoteImport.source);
        }
        // Server and dev wrappers have recovery and HMR paths of their own.
        const isBuild = viteConfig?.command === 'build';
        const isBrowserBuild = isBuild && !isServerBuildContext(this, viteConfig);
        const { build } = this.environment?.config ?? viteConfig ?? {};

        const result = applyRewrites(
          code,
          imports,
          id,
          !isBuild || Boolean(build?.sourcemap),
          usesReactRefresh,
          isBrowserBuild ? (source) => getRemoteImportCode(source, options) : undefined
        );
        return withUsage(result);
      },
    },
  };
}
