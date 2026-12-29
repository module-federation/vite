import { describe, expect, it, vi } from 'vitest';
import type { DevServer } from '../viteTypes';
import { formatDevServerHostForOrigin, onServerClose } from '../devServerHost';

describe('formatDevServerHostForOrigin', () => {
  it.each([
    [undefined, 'localhost'],
    [true, 'localhost'],
    ['', 'localhost'],
    ['0.0.0.0', 'localhost'],
    ['::', 'localhost'],
    ['localhost', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
    ['::1', '[::1]'],
    ['2001:db8::1', '[2001:db8::1]'],
    ['[::1]', '[::1]'],
    ['example.local', 'example.local'],
  ])('formats %j as %j', (host, expected) => {
    expect(formatDevServerHostForOrigin(host)).toBe(expected);
  });
});

describe('onServerClose', () => {
  it('runs every listener once and waits for it when the watcher closes', async () => {
    const calls: string[] = [];
    const close = vi.fn(async () => {});
    const watcher = { close } as unknown as DevServer['watcher'];
    onServerClose({ watcher }, async () => {
      await Promise.resolve();
      calls.push('first');
    });
    onServerClose({ watcher }, () => calls.push('second'));

    await watcher.close();
    expect(calls.sort()).toEqual(['first', 'second']);
    await watcher.close();
    expect(calls).toHaveLength(2);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
