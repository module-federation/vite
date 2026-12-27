import { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import { generateReactIslandSSRDefinition } from '../utils/reactIsland';
import { getVirtualModuleScopeKey } from './virtualModuleScope';

/**
 * Virtual module ID for the SSR exposes map.
 * Separate from the browser exposes: no CSS injection, no document references,
 * and shared packages are imported as bare specifiers (externals in the SSR build).
 */
export function getVirtualExposesSSRId(
  options: Pick<NormalizedModuleFederationOptions, 'internalName' | 'filename'>
) {
  return `virtual:mf-exposes-ssr:${getVirtualModuleScopeKey(options)}`;
}

/**
 * Generates the SSR exposes map module.
 *
 * Differences from the browser version (virtualExposes.ts):
 * - No CSS asset injection (document APIs unavailable on Node)
 * - Shared packages (react, react-dom, etc.) must be externals in the SSR
 *   build so Node resolves them via its own module cache — this is what
 *   guarantees the React singleton is shared with react-dom/server.
 */
export function generateExposesSSR(
  options: NormalizedModuleFederationOptions,
  reactIslandExposes: ReadonlySet<string> = new Set()
) {
  return `
    export default {
    ${Object.keys(options.exposes)
      .map((key) => {
        const source = JSON.stringify(options.exposes[key].import);
        return `${JSON.stringify(key)}: async () => wrap(await import(${source})${reactIslandExposes.has(key) ? ', true' : ''})`;
      })
      .join(',')}
    }
    function wrap(importModule, isIsland) {
      const exportModule = Object.assign({}, importModule)
      ${reactIslandExposes.size ? `if (isIsland) { ${generateReactIslandSSRDefinition(true)} }` : ''}
      return Object.defineProperty(exportModule, "__esModule", {
        value: true,
        enumerable: false
      })
    }
  `;
}
