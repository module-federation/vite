/**
 * Gives the remote entry a new name when the CSS of the remote changes.
 *
 * With `bundleAllCSS`, the chunk with the exposes lists every CSS file. The names of these files are
 * only known after the bundler has hashed the chunks, so they do not count for its hash.
 */
import { isCSSRequest } from 'vite';
import { sha256 } from '../utils/hash';
import type { NormalizedModuleFederationOptions } from '../utils/normalizeModuleFederationOptions';
import type { VitePlugin } from '../utils/viteTypes';
import { getVirtualExposesId } from '../virtualModules/virtualExposes';

const cssHashMetaKey = 'module-federation-css-hash';

export default function pluginRemoteEntryCssHash(
  options: NormalizedModuleFederationOptions
): VitePlugin[] {
  if (!options.bundleAllCSS) return [];

  return [
    {
      name: 'module-federation-remote-entry-css-hash',
      apply: 'build',
      transform(code, id) {
        if (isCSSRequest(id)) return { meta: { [cssHashMetaKey]: sha256(code) } };
      },
      augmentChunkHash({ moduleIds }) {
        if (!moduleIds.some((id) => id.includes(getVirtualExposesId(options)))) return;
        return [...this.getModuleIds()]
          .map((id) => this.getModuleInfo(id)?.meta[cssHashMetaKey] ?? '')
          .sort()
          .join('');
      },
    },
  ];
}
