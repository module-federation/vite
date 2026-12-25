import type { NormalizedModuleFederationOptions } from '../../utils/normalizeModuleFederationOptions';
import { isDynamicOnlyRemote, markDynamicRemote } from '../virtualRemotes';

/** Returns the candidates that stay eagerly loaded once they are also imported dynamically. */
export function filterStaticRemotes(
  candidates: string[],
  options: NormalizedModuleFederationOptions
): string[] {
  for (const remote of candidates) markDynamicRemote(remote, options);
  return candidates.filter((remote) => !isDynamicOnlyRemote(remote, options));
}
