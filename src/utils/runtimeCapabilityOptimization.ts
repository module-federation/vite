import type { UserConfig } from 'vite';
import {
  hasRemotes,
  hasShared,
  isRemoteContainer,
  type NormalizedModuleFederationOptions,
} from './normalizeModuleFederationOptions';

type RuntimeCapabilityOption = 'disableRemote' | 'disableShared' | 'disableSnapshot';
export type DefineConfig = NonNullable<UserConfig['define']>;

const RUNTIME_CAPABILITIES = [
  {
    option: 'disableRemote',
    define: 'FEDERATION_OPTIMIZE_NO_REMOTE',
  },
  {
    option: 'disableShared',
    define: 'FEDERATION_OPTIMIZE_NO_SHARED',
  },
  {
    option: 'disableSnapshot',
    define: 'FEDERATION_OPTIMIZE_NO_SNAPSHOT_PLUGIN',
  },
] as const satisfies ReadonlyArray<{
  option: RuntimeCapabilityOption;
  define: string;
}>;

type RuntimeCapabilityDefineOptions = {
  defaultDisableSnapshot?: boolean;
  onConflict?: (message: string) => void;
  /** Vite's own `define`, where a value set by the user wins. */
  userDefine?: DefineConfig;
};

function isEquivalentBooleanDefine(value: unknown, expected: boolean): boolean {
  return String(value) === JSON.stringify(expected);
}

export function applyRuntimeCapabilityDefines(
  define: DefineConfig,
  options: NormalizedModuleFederationOptions,
  { defaultDisableSnapshot, onConflict, userDefine = define }: RuntimeCapabilityDefineOptions = {}
): void {
  for (const capability of RUNTIME_CAPABILITIES) {
    const explicitValue = options[capability.option];
    const desiredValue =
      capability.option === 'disableSnapshot'
        ? (explicitValue ?? defaultDisableSnapshot)
        : explicitValue;

    if (desiredValue === undefined) continue;

    const existing = capability.define in userDefine ? userDefine : define;
    if (!(capability.define in existing)) {
      define[capability.define] = JSON.stringify(desiredValue);
      continue;
    }

    if (
      explicitValue !== undefined &&
      !isEquivalentBooleanDefine(existing[capability.define], explicitValue)
    ) {
      onConflict?.(
        `${capability.define} define (${existing[capability.define]}) differs from ${capability.option} option (${explicitValue}). The existing define will not be overridden.`
      );
    }
  }

  if (!('FEDERATION_HAS_EXPOSES' in userDefine) && !('FEDERATION_HAS_EXPOSES' in define)) {
    define['FEDERATION_HAS_EXPOSES'] = JSON.stringify(isRemoteContainer(options));
  }
}

export function getRuntimeCapabilityConfigurationWarnings(
  options: NormalizedModuleFederationOptions
): string[] {
  const warnings: string[] = [];

  if (options.disableRemote && hasRemotes(options)) {
    warnings.push(
      'disableRemote is true, but remotes are configured. Remote loading will be unavailable at runtime.'
    );
  }

  if (options.disableShared && hasShared(options)) {
    warnings.push(
      'disableShared is true, but shared dependencies are configured. Shared dependency loading will be unavailable at runtime.'
    );
  }

  return warnings;
}
