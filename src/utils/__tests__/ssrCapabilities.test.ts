import { describe, expect, it } from 'vitest';
import {
  isServerEnvironment,
  isSsrConfig,
  SERVER_ENV_GUARD,
  SSR_ENTRY_LOADER_SPECIFIER,
  SSR_ONLY_RUNTIME_PLUGINS,
  supportsSsrRuntime,
} from '../ssrCapabilities';

it('uses Vite environment detection for generated SSR guards', () => {
  expect(SERVER_ENV_GUARD).toBe('import.meta.env.SSR');
  expect(SERVER_ENV_GUARD).not.toContain('process');
});

describe('SSR plugin constants', () => {
  it('exports the SSR entry loader specifier', () => {
    expect(SSR_ENTRY_LOADER_SPECIFIER).toBe('@module-federation/vite/ssrEntryLoader');
  });

  it('tracks SSR-only runtime plugins', () => {
    expect(SSR_ONLY_RUNTIME_PLUGINS.has(SSR_ENTRY_LOADER_SPECIFIER)).toBe(true);
    expect(SSR_ONLY_RUNTIME_PLUGINS.size).toBe(1);
  });
});

describe('supportsSsrRuntime', () => {
  it('disables everything when there are no remotes', () => {
    expect(supportsSsrRuntime(8, 'serve', false, true)).toBe(false);
    expect(supportsSsrRuntime(5, 'build', false, true)).toBe(false);
  });

  it('enables SSR on Vite 8+ dev', () => {
    expect(supportsSsrRuntime(8, 'serve', true, true)).toBe(true);
  });

  it('disables SSR dev features on Vite 5–7 serve', () => {
    expect(supportsSsrRuntime(7, 'serve', true, true)).toBe(false);
  });

  it('disables SSR features for a client-only build', () => {
    expect(supportsSsrRuntime(8, 'build', true, false)).toBe(false);
  });

  it('enables SSR on an SSR build for older Vite majors', () => {
    expect(supportsSsrRuntime(5, 'build', true, true)).toBe(true);
  });
});

describe('isSsrConfig', () => {
  it('detects legacy SSR builds', () => {
    expect(isSsrConfig({ build: { ssr: true } })).toBe(true);
    expect(isSsrConfig({ build: { ssr: false } })).toBe(false);
  });

  it('detects server environments', () => {
    expect(
      isSsrConfig({ environments: { ssr: { consumer: 'server' }, client: { consumer: 'client' } } })
    ).toBe(true);
    expect(isSsrConfig({ environments: { federation: { build: { ssr: true } } } })).toBe(true);
    expect(isSsrConfig({ environments: { client: { consumer: 'client' } } })).toBe(false);
  });

  it('falls back to the ssr/server environment names', () => {
    expect(isSsrConfig({ environments: { ssr: {} } })).toBe(true);
    expect(isSsrConfig({ environments: { server: {} } })).toBe(true);
    expect(isSsrConfig({ environments: { worker: {} } })).toBe(false);
  });
});

describe('isServerEnvironment', () => {
  it('prefers consumer and build.ssr over the environment name', () => {
    expect(isServerEnvironment('client', { consumer: 'server' })).toBe(true);
    expect(isServerEnvironment('client', { build: { ssr: true } })).toBe(true);
    expect(isServerEnvironment('ssr', { consumer: 'client' })).toBe(true);
    expect(isServerEnvironment('client', { consumer: 'client' })).toBe(false);
    expect(isServerEnvironment(undefined, undefined)).toBe(false);
  });
});
