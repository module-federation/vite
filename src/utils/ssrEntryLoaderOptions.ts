import type { SsrEntryLoaderConfig } from './normalizeModuleFederationOptions';

/**
 * MF runtime plugin factory.
 *
 * Usage in runtimePlugins:
 *   import { ssrEntryLoaderPlugin } from '@module-federation/vite/ssrEntryLoader'
 *   federation({ runtimePlugins: [ssrEntryLoaderPlugin] })
 *
 * The plugin is also injected automatically for SSR contexts by the vite plugin.
 */
export interface SsrEntryLoaderOptions extends SsrEntryLoaderConfig {
  /**
   * Pre-resolved absolute file paths for common shared packages, keyed by
   * bare specifier. Populated at build time by the Vite plugin from the MF
   * plugin's own installed location so the resolution is package-manager-
   * agnostic. ssrEntryLoader uses these directly when rewriting bare specifiers
   * in remote SSR entry temp files — no runtime createRequire walk-up needed.
   */
  resolvedShared?: Record<string, string>;
  /**
   * Share scope consulted by the `'vm'` strategy when linking bare imports.
   * Defaults to `'default'`.
   */
  shareScopeName?: string;
}

export interface ResolvedLoaderOptions
  extends
    Required<Omit<SsrEntryLoaderOptions, 'maxAgeMs'>>,
    Pick<SsrEntryLoaderOptions, 'maxAgeMs'> {
  cacheContext: object;
  federationInstance?: object;
}
