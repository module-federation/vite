/**
 * Records the requests of a page as a waterfall: which response makes the page request which file.
 *
 * `recordRequests()` holds all requests until the page is idle, and then delivers their responses one
 * by one. What the page requests after a response is listed as requested `after` it, and is part of
 * the next `round` trip. A file that waits for several responses comes after the last of them. The
 * result is the same on slow and fast machines. It matches a first visit over HTTP/2: the cache is
 * empty, and there is no limit of six connections per server as with HTTP/1.1.
 *
 * `file` is the name without its hash and the generated prefix of virtual modules. `preloaded` tells
 * whether the page has a preload link for the request.
 *
 * `requests` is complete once `settled()` resolves. `formatRequests()` turns it into a tree for a
 * snapshot, and `countRequests()` into the first line of it.
 */
import type { Page, Route } from '@playwright/test';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface RecordedRequest {
  app: string;
  url: string;
  path: string;
  file: string;
  type: string;
  status: number;
  preloaded: boolean;
  after?: RecordedRequest;
  round: number;
}

const getFile = (pathname: string) =>
  (path.posix.basename(pathname) || 'index.html')
    .replace(/-[\w-]{8}(?=\.(js|css)$)/, '')
    .replace(/_?virtual_mf-?|_*mfe_internal__.*?__mf_owner__\d+/g, '');

const getName = ({ app, file }: RecordedRequest) => `${app}/${file}`;

const byName = (a: RecordedRequest, b: RecordedRequest) => getName(a).localeCompare(getName(b));

async function getPreloadsWhenIdle() {
  await new Promise((resolve) => requestIdleCallback(resolve, { timeout: 1000 }));

  const links = document.querySelectorAll<HTMLLinkElement>(
    '[rel="preload"], [rel="modulepreload"]'
  );

  return [...links].map(({ href }) => href);
}

export async function recordRequests(page: Page, getApp: (origin: string) => string) {
  const requests: RecordedRequest[] = [];
  const held = new Map<RecordedRequest, () => Promise<void>>();
  let pending = 0;
  let delivered: RecordedRequest | undefined;
  let delivering: Promise<void> | undefined;

  async function waitUntilIdle() {
    let preloads;
    let previous;

    do {
      previous = requests.length;
      await delay(20);
      preloads = await page.evaluate(getPreloadsWhenIdle);
    } while (pending > 0 || requests.length > previous);

    return preloads;
  }

  async function deliverHeldResponses() {
    let preloads = await waitUntilIdle();

    while (held.size > 0) {
      const round = [...held.keys()].sort(byName);

      for (const request of round) request.preloaded = preloads.includes(request.url);

      for (const request of round) {
        delivered = request;
        await held.get(request)!();
        held.delete(request);
        preloads = await waitUntilIdle();
      }
    }

    delivering = undefined;
  }

  async function hold(route: Route) {
    pending++;

    const url = route.request().url();
    const { origin, pathname } = new URL(url);
    const after = delivered;
    const response = await route.fetch();

    const request: RecordedRequest = {
      app: getApp(origin),
      url,
      path: pathname,
      file: getFile(pathname),
      type: route.request().resourceType(),
      status: response.status(),
      preloaded: false,
      after,
      round: after ? after.round + 1 : 1,
    };
    requests.push(request);
    pending--;

    if (request.type === 'document') {
      delivered = request;
      await route.fulfill({ response });
    } else {
      held.set(request, () => route.fulfill({ response }));
      delivering ??= deliverHeldResponses();
    }
  }

  await page.route('**/*', hold);

  return {
    requests,
    async settled() {
      await waitUntilIdle();
      await delivering;
    },
  };
}

export const countRequests = (requests: RecordedRequest[]) =>
  `${requests.length} requests in ${requests.at(-1)?.round} round trips`;

export function formatRequests(requests: RecordedRequest[]) {
  const formatAfter = (parent?: RecordedRequest): string[] =>
    requests
      .filter(({ after }) => after === parent)
      .sort(byName)
      .flatMap((request) => {
        const preloaded = request.preloaded ? ' (preloaded)' : '';
        const status = request.status === 200 ? '' : ` (status ${request.status})`;
        const indent = '  '.repeat(request.round - 1);

        return [indent + getName(request) + preloaded + status, ...formatAfter(request)];
      });

  return [countRequests(requests), ...formatAfter()].join('\n');
}
