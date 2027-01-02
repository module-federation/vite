/**
 * The options that change which files a page requests or preloads, and the pages that combine them.
 *
 * All combinations of the options would be thousands of pages. A change to loading nearly always
 * depends on one or two options, so the tests only need every pair of values in at least one page,
 * and every combination of the entry, the import and the share strategy. One page covers many
 * pairs.
 *
 * `parseRows()` reads the pages from a table. `findMissing()` returns the combinations that are in
 * none of them. `recordRow()` builds or serves the apps of a row, opens the page and returns its
 * waterfall (see recordPageLoad.ts).
 *
 * Use this matrix to test how an option changes the requests. Add a test to
 * requests-browser.test.ts only if a row cannot have the setup, or if an effect must be visible
 * without other options.
 *
 * To add an option or a value, add it to `dimensions` and use it in `createPage()`. The tests then
 * list the missing combinations. Change values of existing rows that do not matter for other pairs,
 * or add rows, until none is missing.
 */
import { mergeConfig, type UserConfig } from 'vite';
import { chainedShares, formatRequests, recordPageLoad, type PageApp } from './recordPageLoad';

/**
 * Each comment below tells how an option changes the requests of the page.
 *
 * Terms:
 * - Host: the app that the browser opens.
 * - Remote: an app that supplies modules to the host.
 * - Expose: a module that a remote supplies.
 * - Share: a package that the host and the remotes can use together.
 * - Startup: the time before `main.js` of the host runs.
 * - Preload: a request for a file before the code imports that file.
 *
 * The first value of each option is the default. A test title always shows `entry`, `import` and
 * `strategy`. It shows the other options only if their value is not the default. The value `-`
 * means that the option has no effect, because the page has no shares.
 */
export const dimensions = {
  // The first file that the host loads from a remote.
  // - mf-manifest.json: lists the files of each expose. Thus, the host can preload them.
  // - remoteEntry.var.js: a script that imports remoteEntry.js. The host does not preload it.
  entry: ['remoteEntry.js', 'mf-manifest.json', 'remoteEntry.var.js'],

  // How the host imports an expose.
  // - dynamic: `main.js` calls `import()`.
  // - static: `main.js` has an `import` statement. The expose loads before `main.js` runs.
  // - lazy page: `main.js` calls `import()` for `page.js`. `page.js` has an `import` statement for
  //   the expose. The expose loads before `page.js` runs.
  import: ['dynamic', 'static', 'lazy page'],

  // The `shareStrategy` of all apps. It selects the remote entries that the host loads at startup.
  // - version-first: the entry of each remote that the host imports.
  // - loaded-first: only the entry of each remote that `main.js` imports with an `import`
  //   statement.
  strategy: ['version-first', 'loaded-first'],

  // The number of remotes, and how they connect.
  // - two: the host imports one expose from each remote at the same time.
  // - nested: the host imports one remote. The expose of that remote imports a second remote.
  remotes: ['one', 'two', 'nested'],

  // The apps that have the shares, and their versions. Together with `shares`, this selects the
  // copy of a share that the page loads.
  // - newer host, newer remote: this app has the newer version. All apps accept both versions.
  // - only remote: the host has no shares.
  // - incompatible: the host has version 2 and the remote has version 1. Each accepts only its own.
  provider: ['newer host', 'newer remote', 'only remote', 'incompatible', 'no shares'],

  // The configuration of each share.
  // - singleton: the page uses one copy, also if the versions are incompatible.
  // - not singleton: the page can use more than one copy.
  // - eager: a singleton that an app loads together with its entry, not when the code imports it.
  // - import: false: the remote has no copy. It uses the copy of the host.
  // - treeShaking: a build adds files that contain only the used exports of a share.
  shares: ['singleton', 'not singleton', 'eager', 'import: false', 'treeShaking', '-'],

  // Whether `main.js` of the host imports a share. If it does, the host loads the generated module
  // that selects the copy of the share at startup. If not, that module loads later or not at all.
  'host uses shares': ['no', 'yes', '-'],

  // The stylesheets that load with an expose.
  // - per expose: the stylesheets that the expose imports.
  // - bundleAllCSS: all stylesheets of the remote.
  // - manual: none. The expose gets the URLs and must add the stylesheets.
  // - one file: `cssCodeSplit: false` puts all CSS of the remote in one file. `bundleAllCSS` loads
  //   it.
  css: ['per expose', 'bundleAllCSS', 'manual', 'one file'],

  // The `hostInitInjectLocation` of the host: the location of the code that starts the host.
  // - html: a script in the HTML file.
  // - entry: the entry module of the host.
  // The plugin uses different code for each location to add the preloads.
  'host init': ['html', 'entry'],

  // The app that has `build.modulePreload: false`. The build of that app adds no preloads. Thus,
  // the browser finds a file only after it receives the file that imports it.
  modulePreload: ['yes', 'not in host', 'not in remote'],

  // Changes to the Module Federation runtime.
  // - runtimePlugins: the host has a runtime plugin. Thus, at startup, the host does not preload
  //   the files that a manifest lists.
  // - externalRuntime: the remotes use the runtime core of the host. This has the same effect on
  //   the files that a manifest lists.
  // - dts: only for dev. Each app also loads a runtime plugin for type hints.
  runtime: ['default', 'runtimePlugins', 'externalRuntime', 'dts'],

  // The `build.chunkImportMap` of all apps. Chunks import other chunks by a stable name, and an
  // import map changes the name to a file. The host cannot preload a chunk of an expose that has
  // such imports until the remote entry adds its import map.
  chunkImportMap: ['no', 'yes'],
} as const;

type Dimensions = Partial<Record<keyof typeof dimensions, readonly string[]>>;

type Row<D extends Dimensions = typeof dimensions> = {
  [Name in keyof D]: D[Name] extends readonly (infer Value)[] ? Value : never;
};

type BuildOption = 'css' | 'modulePreload' | 'chunkImportMap';

type PageRow = Omit<Row, BuildOption> & Partial<Pick<Row, BuildOption>>;

const splitLine = (line: string) => line.split('|').map((cell) => cell.trim());

export function parseRows<D extends Dimensions>(options: D, table: string) {
  const [names, ...lines] = table.trim().split('\n').map(splitLine);

  return lines.map((values) => {
    const row = Object.fromEntries(names.map((name, index) => [name, values[index]]));

    for (const [name, allowed] of Object.entries(options))
      if (!allowed.includes(row[name])) throw new Error(`${name} cannot be "${row[name]}"`);

    return row as Row<D>;
  });
}

const combine = (options: Dimensions, names: string[]) =>
  names.reduce<Record<string, string>[]>(
    (combinations, name) =>
      combinations.flatMap((values) =>
        options[name as keyof Dimensions]!.map((value) => ({ ...values, [name]: value }))
      ),
    [{}]
  );

/** A `-` is for an option without an effect, which there is only without shares. */
function isPossible({ provider, shares, 'host uses shares': used }: Partial<Row>) {
  if (shares === '-' || used === '-') return false;
  if (provider === 'no shares') return !shares && !used;

  return !(provider === 'only remote' && (shares === 'import: false' || used === 'yes'));
}

export function findMissing<D extends Dimensions>(options: D, rows: Row<D>[]) {
  const names = Object.keys(options);
  const pairs = names.flatMap((name, index) =>
    names.slice(index + 1).map((other) => [name, other])
  );

  return [['entry', 'import', 'strategy'], ...pairs]
    .flatMap((group) => combine(options, group))
    .filter(isPossible)
    .map((values) => Object.entries(values))
    .filter(
      (values) =>
        !rows.some((row) => values.every(([name, value]) => Reflect.get(row, name) === value))
    )
    .map((values) => values.map(([name, value]) => `${name}: ${value}`).join(', '));
}

export function getTitle({ entry, import: importType, strategy, ...row }: PageRow) {
  const changed = Object.entries(row).filter(
    ([name, value]) => value !== '-' && value !== dimensions[name as keyof typeof row]![0]
  );

  return [entry, importType, strategy, ...changed.map(([name, value]) => `${name}: ${value}`)].join(
    ', '
  );
}

const hostVersions = {
  'newer host': '1.1.0',
  'newer remote': '0.9.0',
  'only remote': undefined,
  incompatible: '2.0.0',
  'no shares': undefined,
};

const shareOptions = {
  singleton: { singleton: true },
  'not singleton': {},
  eager: { singleton: true, eager: true },
  'import: false': { singleton: true },
  treeShaking: { treeShaking: { mode: 'runtime-infer' } },
};

function createPage({
  entry,
  import: importType,
  strategy: shareStrategy,
  remotes,
  provider,
  shares,
  'host uses shares': hostUsesShares,
  css = 'per expose',
  'host init': hostInitInjectLocation,
  modulePreload = 'yes',
  runtime,
  chunkImportMap = 'no',
}: PageRow) {
  const dts = runtime === 'dts';

  const createShares = (version?: string) =>
    version && shares !== '-'
      ? chainedShares({
          version,
          requiredVersion: provider === 'incompatible' ? `^${version}` : '*',
          ...shareOptions[shares],
        })
      : {};

  const createViteConfig = (
    withoutPreload: typeof modulePreload,
    build: UserConfig['build'] = {}
  ) =>
    mergeConfig<UserConfig, UserConfig>(
      {
        build: {
          ...(modulePreload === withoutPreload ? { modulePreload: false } : {}),
          ...(chunkImportMap === 'yes' ? { chunkImportMap: true } : {}),
        },
      },
      { build }
    );

  const createRemote = (inner = `const inner = 'widget';`): PageApp => ({
    fixture: 'chained-shares-remote',
    files: {
      'widget.js': `import './widget.css';
        import './common.js';
        import { describe } from 'gamma';
        ${inner}
        export const value = describe() + ' ' + inner;`,
      'widget.css': 'body { color: red }',
      'button.js': `import './button.css'; import './common.js';`,
      'button.css': 'button { color: blue }',
      'common.js': `console.log('common');`,
    },
    federation: {
      exposes: {
        './Widget': {
          import: './widget.js',
          cssInjection: css === 'manual' ? 'manual' : 'head',
        },
        './Button': './button.js',
      },
      shared:
        shares === 'import: false'
          ? chainedShares({ singleton: true, import: false })
          : createShares('1.0.0'),
      shareStrategy,
      bundleAllCSS: css === 'bundleAllCSS' || css === 'one file',
      experiments: { externalRuntime: runtime === 'externalRuntime' },
      dts,
    },
    viteConfig: createViteConfig('not in remote', { cssCodeSplit: css !== 'one file' }),
  });

  const apps = {
    one: { remote: createRemote() },
    two: { remote: createRemote(), other: createRemote() },
    nested: {
      inner: createRemote(),
      remote: {
        ...createRemote(`import { value as inner } from 'inner/Widget';`),
        uses: ['inner'],
      },
    },
  };

  const names = remotes === 'two' ? ['remote', 'other'] : ['remote'];
  const staticImport = `${names.map((name) => `import { value as ${name} } from '${name}/Widget';`).join('\n')}
    document.body.textContent = [${names}].join();`;
  const imports = {
    dynamic: `Promise.all([${names.map((name) => `import('${name}/Widget')`)}])
      .then((widgets) => document.body.textContent = widgets.map(({ value }) => value).join());`,
    static: staticImport,
    'lazy page': `import('./page.js');`,
  };

  const host: PageApp = {
    fixture: 'chained-shares-remote',
    files: {
      'index.html': '<script type="module" src="/main.js"></script>',
      'main.js': (hostUsesShares === 'yes' ? `import 'gamma';\n` : '') + imports[importType],
      // Vite 8.5 no longer preloads a page without other files, so this one has a stylesheet.
      'page.js': `import './page.css';\n` + staticImport,
      'page.css': 'body { margin: 0 }',
      'plugin.js': `export default () => ({ name: 'plugin' });`,
    },
    federation: {
      shared: createShares(hostVersions[provider]),
      shareStrategy,
      hostInitInjectLocation,
      runtimePlugins: runtime === 'runtimePlugins' ? ['./plugin.js'] : [],
      experiments: { provideExternalRuntime: runtime === 'externalRuntime' },
      dts,
    },
    viteConfig: createViteConfig('not in host'),
  };

  const inner = remotes === 'nested' ? 'alpha beta gamma widget' : 'widget';
  const result = names.map(() => `alpha beta gamma ${inner}`).join();

  return { entry, remotes: apps[remotes], host, result };
}

export async function recordRow(row: PageRow, serve: 'app' | 'devApp') {
  return formatRequests(await recordPageLoad({ serve, ...createPage(row) }));
}
