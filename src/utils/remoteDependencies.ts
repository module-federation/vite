import { readFileSync } from 'node:fs';
import * as vite from 'vite';
import { findModuleImportDescriptors, getScannableModuleSource } from './htmlEntryUtils';
import { isNodeModulePath } from './pathNormalization';
import { getRemoteRequest } from '../virtualModules/virtualRemotes';

export interface ResolveContext {
  resolve(source: string, importer?: string): Promise<{ id: string } | null | undefined>;
  getModuleInfo: vite.Rollup.PluginContext['getModuleInfo'];
}

interface ImportSource {
  source: string;
  dynamic: boolean;
}

interface ModuleEdges {
  remotes: string[];
  staticImports: string[];
  dynamicImports: string[];
}

export type RemoteDependencyCache = Map<string, Promise<ModuleEdges>>;

function collectImportSources(code: string): ImportSource[] {
  const sources = new Map<string, boolean>();

  for (const { source, kind, syntax, typeOnly } of findModuleImportDescriptors(code)) {
    if (syntax !== 'import' || typeOnly) continue;
    const dynamic = kind === 'dynamic';
    sources.set(source, (sources.get(source) ?? true) && dynamic);
  }

  return Array.from(sources, ([source, dynamic]) => ({ source, dynamic })).sort((a, b) =>
    a.source.localeCompare(b.source)
  );
}

// Vite turns these imports into a string, a URL or a worker, so the module itself does not run.
const NOT_EXECUTED_QUERY_RE = /[?&](?:raw|url|worker|sharedworker)\b/;

function shouldScanResolvedImport(id: string): boolean {
  if (!id || id.includes('\0') || NOT_EXECUTED_QUERY_RE.test(id)) return false;
  if (isNodeModulePath(id)) return false;
  return /\.(?:[cm]?[jt]sx?|vue|svelte)(?:\?|$)/.test(id);
}

const TS_MODULE_RE = /\.[cm]?tsx?$/;

/**
 * The module as Vite's TypeScript transform leaves it. A value-style import used only as a type
 * (`import { Props } from 'remote/Widget'`) is dropped there, so it loads nothing at runtime.
 * `transformWithOxc` is Vite 8+; `transformWithEsbuild` needs esbuild, which Vite 8 no longer ships.
 */
async function withoutTypeOnlyImports(id: string, code: string): Promise<string> {
  if (!TS_MODULE_RE.test(id)) return code;
  // Vite 5-7 compatibility: only Vite 8 exports `transformWithOxc`.
  const { transformWithOxc }: Partial<typeof vite> = vite;
  try {
    const result = transformWithOxc
      ? await transformWithOxc(code, id, { jsx: 'preserve' })
      : await vite.transformWithEsbuild(code, id, { jsx: 'preserve' });
    return result.code;
  } catch {
    return code;
  }
}

async function readModuleEdges(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean,
  followDynamicImports: boolean
): Promise<ModuleEdges> {
  // Routers split a route with a query: `route.tsx?tsr-split=component`.
  const file = id.replace(/\?.*$/, '');
  let code: string;
  try {
    code = getScannableModuleSource(file, readFileSync(file, 'utf8'));
  } catch {
    return { remotes: [], staticImports: [], dynamicImports: [] };
  }

  const sources = collectImportSources(await withoutTypeOnlyImports(file, code));
  const edges: ModuleEdges = { remotes: [], staticImports: [], dynamicImports: [] };

  const collectEdge = async ({ source, dynamic }: ImportSource) => {
    if (dynamic && !followDynamicImports) return;
    if (isRemoteImport(source)) {
      if (!dynamic) edges.remotes.push(source);
      return;
    }

    // Value-style type imports (`import { JsonValue } from 'type-fest'`) never reach the bundler,
    // and Vite throws for packages without a runtime entry or a missing `exports` subpath. An
    // import that cannot be resolved cannot be a remote.
    let resolved: Awaited<ReturnType<ResolveContext['resolve']>>;
    try {
      resolved = await ctx.resolve(source, id);
    } catch {
      return;
    }
    if (resolved?.id && shouldScanResolvedImport(resolved.id)) {
      (dynamic ? edges.dynamicImports : edges.staticImports).push(resolved.id);
    }
  };

  await Promise.all(sources.map(collectEdge));
  return edges;
}

async function readGraphEdges(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean,
  followDynamicImports: boolean
): Promise<ModuleEdges> {
  const info = ctx.getModuleInfo(id);
  if (!info) return readModuleEdges(ctx, id, isRemoteImport, followDynamicImports);

  const edges: ModuleEdges = {
    remotes: [],
    staticImports: [],
    dynamicImports: info.dynamicallyImportedIds.filter(shouldScanResolvedImport),
  };

  for (const importedId of info.importedIds) {
    const request = getRemoteRequest(importedId);
    if (request && isRemoteImport(request)) edges.remotes.push(request);
    else if (shouldScanResolvedImport(importedId)) edges.staticImports.push(importedId);
  }

  return edges;
}

/**
 * Static remote imports in the module graph rooted at `id`: the remotes whose
 * bindings must be ready before the graph is used. `followDynamicImports: false`
 * stops at local `import()` boundaries, which load only after their own remotes are ready.
 */
export async function collectRemoteDependencies(
  ctx: ResolveContext,
  id: string,
  isRemoteImport: (source: string) => boolean,
  {
    followDynamicImports = true,
    cache = new Map() as RemoteDependencyCache,
    isGraphComplete = false,
  } = {}
): Promise<string[]> {
  const dependencies = new Set<string>();
  const seen = new Set([id]);
  const readEdges = isGraphComplete ? readGraphEdges : readModuleEdges;

  const readCachedEdges = (current: string) => {
    // Static-only scans omit lazy edges, so a full scan must use a separate key.
    const key = followDynamicImports ? current : '\0static:' + current;
    let edges = cache.get(key);
    if (!edges) {
      edges = readEdges(ctx, current, isRemoteImport, followDynamicImports);
      cache.set(key, edges);
    }

    return edges;
  };

  let pending = [id].filter(shouldScanResolvedImport);

  while (pending.length > 0) {
    const edges = await Promise.all(pending.map(readCachedEdges));
    pending = [];

    for (const { remotes, staticImports, dynamicImports } of edges) {
      for (const remote of remotes) dependencies.add(remote);

      const imports = followDynamicImports ? staticImports.concat(dynamicImports) : staticImports;
      for (const imported of imports) {
        if (seen.has(imported)) continue;
        seen.add(imported);
        pending.push(imported);
      }
    }
  }

  return Array.from(dependencies).sort();
}
