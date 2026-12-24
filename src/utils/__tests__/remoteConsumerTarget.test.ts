import { describe, expect, it } from 'vitest';
import {
  isClientEnvironment,
  isDedicatedSsrEnvironment,
  isServerBuildContext,
  resolveEnvironmentConsumerTarget,
  resolveRemoteConsumer,
} from '../remoteConsumerTarget';

describe('resolveRemoteConsumer', () => {
  it('returns unified when the Environment API is off', () => {
    expect(resolveRemoteConsumer({}, false)).toBe('unified');
    expect(resolveRemoteConsumer({ environment: { name: 'ssr', config: {} } }, false)).toBe(
      'unified'
    );
  });

  it('maps client and missing env to client when multi-environment is on', () => {
    expect(resolveRemoteConsumer({}, true)).toBe('client');
    expect(resolveRemoteConsumer({ environment: { name: 'client', config: {} } }, true)).toBe(
      'client'
    );
    expect(
      resolveRemoteConsumer(
        { environment: { name: 'federation', config: { consumer: 'client' } } },
        true
      )
    ).toBe('client');
  });

  it('maps non-client environments to server', () => {
    expect(resolveRemoteConsumer({ environment: { name: 'ssr', config: {} } }, true)).toBe(
      'server'
    );
    expect(resolveRemoteConsumer({ environment: { name: 'rsc', config: {} } }, true)).toBe(
      'server'
    );
    expect(
      resolveRemoteConsumer(
        { environment: { name: 'federation', config: { consumer: 'server' } } },
        true
      )
    ).toBe('server');
  });
});

describe('resolveEnvironmentConsumerTarget', () => {
  it('returns undefined without an environment context', () => {
    expect(resolveEnvironmentConsumerTarget(undefined)).toBeUndefined();
    expect(resolveEnvironmentConsumerTarget(null)).toBeUndefined();
    expect(resolveEnvironmentConsumerTarget({})).toBeUndefined();
  });

  it('prefers the Vite consumer role over the environment name', () => {
    expect(
      resolveEnvironmentConsumerTarget({
        environment: { name: 'federation', config: { consumer: 'client' } },
      })
    ).toBe('client');
    expect(
      resolveEnvironmentConsumerTarget({
        environment: { name: 'client', config: { consumer: 'server' } },
      })
    ).toBe('server');
  });

  it('falls back to the environment name when consumer is missing', () => {
    expect(resolveEnvironmentConsumerTarget({ environment: { name: '', config: {} } })).toBe(
      'client'
    );
    expect(resolveEnvironmentConsumerTarget({ environment: { name: 'client', config: {} } })).toBe(
      'client'
    );
    expect(resolveEnvironmentConsumerTarget({ environment: { name: 'ssr', config: {} } })).toBe(
      'server'
    );
  });
});

describe('isClientEnvironment', () => {
  it('treats missing context and client environments as client', () => {
    expect(isClientEnvironment(undefined)).toBe(true);
    expect(isClientEnvironment({ environment: { name: 'client', config: {} } })).toBe(true);
    expect(
      isClientEnvironment({ environment: { name: 'federation', config: { consumer: 'client' } } })
    ).toBe(true);
  });

  it('rejects server environments', () => {
    expect(isClientEnvironment({ environment: { name: 'ssr', config: {} } })).toBe(false);
    expect(
      isClientEnvironment({ environment: { name: 'federation', config: { consumer: 'server' } } })
    ).toBe(false);
  });
});

describe('isServerBuildContext', () => {
  it('prefers the hook environment over the root build.ssr flag', () => {
    expect(
      isServerBuildContext(
        { environment: { name: 'federation', config: { consumer: 'server' } } },
        {}
      )
    ).toBe(true);
    expect(
      isServerBuildContext(
        { environment: { name: 'federation', config: { consumer: 'client' } } },
        { build: { ssr: true } }
      )
    ).toBe(false);
  });

  it('falls back to build.ssr without an environment and tolerates a missing config', () => {
    expect(isServerBuildContext({}, { build: { ssr: true } })).toBe(true);
    expect(isServerBuildContext({}, { build: { ssr: 'src/entry.ts' } })).toBe(true);
    expect(isServerBuildContext({}, {})).toBe(false);
    expect(isServerBuildContext({}, undefined)).toBe(false);
  });
});

describe('isDedicatedSsrEnvironment', () => {
  it('matches only the configured environment', () => {
    const options = { ssrEnvironment: 'mf_server' };
    expect(
      isDedicatedSsrEnvironment({ environment: { name: 'mf_server', config: {} } }, options)
    ).toBe(true);
    expect(isDedicatedSsrEnvironment({ environment: { name: 'ssr', config: {} } }, options)).toBe(
      false
    );
    expect(isDedicatedSsrEnvironment({}, options)).toBe(false);
  });

  it('is false without ssrEnvironment', () => {
    expect(isDedicatedSsrEnvironment({ environment: { name: 'ssr', config: {} } }, {})).toBe(false);
  });
});
