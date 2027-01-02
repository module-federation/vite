# Vite plugin for Module Federation

[![npm](https://img.shields.io/npm/v/@module-federation/vite.svg)](https://www.npmjs.com/package/@module-federation/vite)

## Vite and VoidZero recommend this plugin

[Read the announcement](https://www.linkedin.com/posts/voidzero_github-module-federationvite-vite-plugin-activity-7449452398202241024-JyAL).

<br />

<a href="https://github.com/sponsors/gioboa">
  <img src="./docs/sponsors.png" alt="Sponsors" width="677" />
</a>

## Become a sponsor

[Support this project on GitHub Sponsors](https://github.com/sponsors/gioboa)

## Reason why 🤔

[Microservices](https://martinfowler.com/articles/microservices.html) nowadays is a well-known concept and maybe you are using it in your current company.
Do you know that now you can apply similar ideas on the Frontend?
With [Module Federation](https://blog.logrocket.com/building-micro-frontends-webpacks-module-federation/#:~:text=Module%20federation%20is%20a%20JavaScript,between%20two%20different%20application%20codebases.) you can load separately compiled and deployed code into a unique application.
This plugin makes Module Federation work together with [Vite](https://vitejs.dev/).

## Working implementations

Examples live in [`gioboa/module-federation-vite-examples`](https://github.com/gioboa/module-federation-vite-examples):

| Example                                                                                          | Host            | Remote            | Framework                       |
| ------------------------------------------------------------------------------------------------ | --------------- | ----------------- | ------------------------------- |
| [Alpine](https://github.com/gioboa/module-federation-vite-examples/tree/main/alpine)             | `alpine-host`   | `alpine-remote`   | Alpine.js                       |
| [Analog](https://github.com/gioboa/module-federation-vite-examples/tree/main/analog)             | `analog-host`   | `analog-remote`   | Angular + Analog                |
| [Angular](https://github.com/gioboa/module-federation-vite-examples/tree/main/angular)           | `angular-host`  | `angular-remote`  | Angular + vite-plugin-ngp       |
| [Astro](https://github.com/gioboa/module-federation-vite-examples/tree/main/astro)               | `astro-host`    | `astro-remote`    | Astro 7                         |
| [Ember](https://github.com/gioboa/module-federation-vite-examples/tree/main/ember)               | `ember-host`    | `ember-remote`    | Ember 7                         |
| [Lit](https://github.com/gioboa/module-federation-vite-examples/tree/main/lit)                   | `lit-host`      | `lit-remote`      | Lit                             |
| [Nuxt](https://github.com/gioboa/module-federation-vite-examples/tree/main/nuxt)                 | `nuxt-host`     | `nuxt-remote`     | Nuxt 4                          |
| [Nx](https://github.com/gioboa/react-nx-microfrontend-demo)                                      | `host`          | `remote`          | React + Nx                      |
| [Preact](https://github.com/gioboa/module-federation-vite-examples/tree/main/preact)             | `preact-host`   | `preact-remote`   | Preact 10                       |
| [React](https://github.com/gioboa/module-federation-vite-examples/tree/main/react)               | `react-host`    | `react-remote`    | React 19                        |
| [React Router](https://github.com/gioboa/module-federation-vite-examples/tree/main/react-router) | `rr-host`       | `rr-remote`       | React Router 8 (SSR) + React 19 |
| [Solid](https://github.com/gioboa/module-federation-vite-examples/tree/main/solid)               | `solid-host`    | `solid-remote`    | Solid                           |
| [Svelte](https://github.com/gioboa/module-federation-vite-examples/tree/main/svelte)             | `svelte-host`   | `svelte-remote`   | Svelte 5                        |
| [TanStack](https://github.com/gioboa/module-federation-vite-examples/tree/main/tanstack)         | `tanstack-host` | `tanstack-remote` | TanStack Router + React 19      |
| [Turborepo](https://github.com/gioboa/react-turborepo-microfrontend-demo)                        | `host`          | `remote`          | React + Turborepo               |
| [Vinext](https://github.com/gioboa/module-federation-vite-examples/tree/main/vinext)             | `vinext-host`   | `vinext-remote`   | Vinext + Next 16 + React 19     |
| [Vue](https://github.com/gioboa/module-federation-vite-examples/tree/main/vue)                   | `vue-host`      | `vue-remote`      | Vue 3                           |

## Try this crazy example with all these bundlers together

<img src="./docs/multi-example.png"/>

<p float="left">
  <img src="./docs/vite.webp" width="150" />
  <img src="./docs/webpack.webp" width="160" /> 
  <img src="./docs/rspack.webp" width="200" />
</p>

```bash
pnpm install
pnpm run build
pnpm run multi-example
```

## Getting started 🚀

[https://module-federation.io/integrations/build-tool/vite](https://module-federation.io/integrations/build-tool/vite)

With **@module-federation/vite**, the process becomes delightfully simple, you will only find the differences from a normal Vite configuration.

> This example is with [Vue.js](https://vuejs.org/)</br>
> The @module-federation/vite configuration remains the same for different frameworks.

## Migrating from OriginJS

Migrating from `@originjs/vite-plugin-federation` requires an explicit remote-entry format and runtime review, particularly for dynamic remotes, shared dependencies, and mixed bundlers. See the [OriginJS migration guide](./docs/MIGRATING_FROM_ORIGINJS.md) for step-by-step migration and incremental deployment guidance.

## Dedicated configuration file

You can keep Module Federation options in `module-federation.config.ts`.

```ts
import { createModuleFederationConfig } from "@module-federation/vite";

export default createModuleFederationConfig({
  name: "remote",
  filename: "remoteEntry.js",
  exposes: {
    "./remote-app": "./src/App.vue",
  },
  shared: ["vue"],
});
```

```ts
import { defineConfig } from "vite";
import { federation } from "@module-federation/vite";
import moduleFederationConfig from "./module-federation.config";

export default defineConfig({
  plugins: [federation(moduleFederationConfig)],
});
```

## The Remote Application configuration

file: **remote/vite.config.ts**

```ts
import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite'; 👈

export default defineConfig({
  [...]
  plugins: [
    [...]
    federation({ 👈
      name: "remote",
      filename: "remoteEntry.js",
      // optional: additional "var" remoteEntry file
      // needed only for legacy hosts with "var" usage (remote.type = 'var')
      varFilename: "varRemoteEntry.js",
      // optional: exact name of the SSR remote entry
      // default: "<filename base>.ssr.js" (e.g. remoteEntry.ssr.js)
      ssrFilename: "remoteEntry.ssr.js",
      exposes: {
        "./remote-app": "./src/App.vue",
      },
      shared: ["vue"],
    }),
  ],
  server: {
    origin: "http://localhost:{Your port}"
  },
  [...]
});
```

In this remote app configuration, we define a remoteEntry.js file that will expose the App component.
The shared property ensures that both host and remote applications use the same vue library.

### Host-only shared dependencies

Use `import: false` when a dependency must be provided by the host and should not be bundled as a local fallback. If it is intentionally not installed locally, the named-export detection warning can be suppressed:

```ts
shared: {
  "@pos-dashboard/host": {
    singleton: true,
    import: false,
    suppressMissingImportWarning: true,
  },
},
```

`suppressMissingImportWarning` defaults to `false`. Enable it only when the host is guaranteed to provide the dependency and local named-export detection is unnecessary.

In a production build, a host-only dependency that the exposed modules reach only through a dynamic `import()` is not fetched while the remote initializes. It is loaded from the host's provider when that `import()` runs, before the imported chunk evaluates. A dependency imported statically by an exposed module, or configured with `eager: true`, is still loaded during initialization.

### Shared dependencies installed in several places

An absolute import that resolves inside a different `node_modules` directory than the one the share itself resolves to, for example a workspace package with its own nested copy, is not treated as the shared module by default. Set `allowNodeModulesSuffixMatch: true` on the share to match it by the path after `node_modules/`, as webpack and rspack do with the same option:

```ts
shared: {
  react: { singleton: true, allowNodeModulesSuffixMatch: true },
},
```

### CommonJS files in your app (Vite 5–7)

In builds, Vite 5–7 convert only the CommonJS files of packages. If your own source files use `require()` or `module.exports`, add them to `build.commonjsOptions.include`. Keep `/node_modules/`, because the option replaces Vite's default:

```ts
build: {
  commonjsOptions: {
    include: [/node_modules/, /src/],
  },
},
```

Vite 8 needs no configuration for this.

### CSS inside Shadow DOM

A CSS file imported normally by an exposed module is appended to `document.head`, where it does not style elements inside a shadow root. To place it in a `ShadowRoot` instead, import it with Vite's `?url` suffix: Vite emits the processed, content-hashed stylesheet and returns its URL without injecting it anywhere.

```js
import stylesHref from "./styles.css?url";

export function mount(shadowRoot) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = stylesHref;
  shadowRoot.appendChild(link);
}
```

Build the remote with `base: "./"` (or an absolute `base` such as `https://cdn.example.com/remote/`). With the default `base: "/"`, the URL is `/assets/...` and resolves against the host's origin. Use `?inline` instead to get the CSS as a string, for example for `adoptedStyleSheets`.

When the CSS comes from imports you don't control, such as a component library, set `cssInjection: "manual"` on the expose. Its CSS, including the CSS of its lazy chunks, is then not appended to `document.head` and is left out of `mf-manifest.json`. Instead, the final content-hashed URLs are set on `window["css__{name}__{exposeKey}"]` before the exposed module runs, the same contract as OriginJS `dontAppendStylesToHead`:

```js
// remote vite.config: exposes: { "./Card": { import: "./src/Card", cssInjection: "manual" } }
export async function init(shadowRoot) {
  for (const href of window["css__remote__./Card"] ?? []) {
    shadowRoot.appendChild(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
  }
}
```

A stylesheet that the remote's own app or another expose also loads is still appended to `document.head`. `cssInjection` applies to builds only.

## The Host Application configuration

file **host/vite.config.ts**

```ts
import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite'; 👈

export default defineConfig({
  [...]
  plugins: [
    [...]
    federation({ 👈
      name: "host",
      remotes: {
        remote: {
          type: "module", // omitted object type defaults to "var" with a warning
          name: "remote",
          entry: "https://[...]/remoteEntry.js",
          entryGlobalName: "remote",
          shareScope: "default",
        },
      },
      filename: "remoteEntry.js",
      shared: ["vue"],
      // Optional parameter that controls where the host initialization script is injected.
      // By default, it is injected into the index.html file.
      // You can set this to "entry" to inject it into the entry script instead.
      // Recommended for SSR hosts without index.html (Nitro, TanStack Start) so
      // initHost() completes before hydrateRoot and @module-federation/bridge-react
      // remotes render on first paint.
      hostInitInjectLocation: "html", // or "entry"
      // Controls whether all CSS assets from the bundle should be added to every exposed module.
      // When false (default), the plugin will not process any CSS assets.
      // When true, all CSS assets are bundled into every exposed module.
      bundleAllCSS: false, // or true
      // Timeout for parsing modules in seconds. Defaults to 10 seconds.
      // Unless moduleParseIdleTimeout is set, this value is used as an idle
      // timeout: it resets on every parsed module.
      moduleParseTimeout: 10,
      // Idle timeout for parsing modules in seconds. When set, the timeout
      // resets on every parsed module and only fires when there has been no
      // module activity for the configured duration. Prefer this over
      // moduleParseTimeout for large codebases where total build time may
      // exceed the fixed timeout value.
      moduleParseIdleTimeout: 10,
      // Controls whether module federation manifest artifacts are generated.
      // Type: boolean | object
      // - false/undefined: no manifest generated
      // - true: generates mf-manifest.json + mf-stats.json (default names)
      // - object: overrides fileName/filePath and asset analysis behavior
      manifest: {
        // Optional output file name for runtime manifest.
        // Default: "mf-manifest.json"
        fileName: "mf-manifest.json",
        // Optional output directory/path for both artifacts.
        // Example: "dist/" -> dist/mf-manifest.json + dist/mf-stats.json
        filePath: "dist/",
        // If true, skips asset analysis.
        // Effect: shared/exposes are omitted from manifest and assetAnalysis is omitted from stats.
        // It also disables the preload-helper patch used for remotes.
        // In serve for consumer-only apps, this defaults to true unless explicitly set.
        disableAssetsAnalyze: false,
        // Optional hook to mutate generated manifest/stats data.
        additionalData: ({ stats }) => {
          stats.metaData.deployEnv = process.env.NODE_ENV;
          stats.metaData.region = "eu";
          stats.custom = {
            buildId: process.env.BUILD_ID,
          };
        },
        // Or return a replacement/merged object.
        // additionalData: ({ stats }) => ({
        //   ...stats,
        //   custom: { buildId: process.env.BUILD_ID },
        // }),
      },
    }),
  ],
  server: {
    origin: "http://localhost:{Your port}"
  },
  [...]
});
```

The host app configuration specifies its name, the filename of its exposed remote entry remoteEntry.js, and importantly, the configuration of the remote application to load.
Object remotes that omit `type` retain the legacy `"var"` default and emit a warning. Use `type: "module"` for Vite ESM remotes. Use `type: "var"` explicitly only for global-format remotes, such as Webpack/Rspack remotes or a Vite remote's `varFilename` output.

If your app offers a retry when a remote fails to load, use the remote's `mf-manifest.json` as `entry`. Chrome does not request a failed `import()` URL again until the page reloads, so retrying a `remoteEntry.js` that failed to load does not work there. Firefox and Safari do request it again.

The optional `varFilename` wrapper registers the container on `globalThis[name]` and throws if that name already belongs to another global (e.g. `window`, `self`, `location`), even when its value is `0`, `false`, `""` or `null` (e.g. `length`). Use a distinct name or an ESM remote (`type: "module"`). Loading the wrapper again keeps the existing container.
You can specify the place the host initialization file is injected with the **hostInitInjectLocation** option, which is described in the example code above.
The **moduleParseTimeout** option sets how long, in seconds, the build waits for module parsing before it resolves. When **moduleParseIdleTimeout** is not set, this value is used as an idle timeout: the timer resets on every parsed module and only fires after that long with no module activity. It is not a fixed limit on total build time.
The **moduleParseIdleTimeout** option sets the idle timeout directly, and takes precedence over **moduleParseTimeout** when both are set.

`federation()` returns no plugins when `NODE_ENV` is `test` or when `VITEST` or `JEST_WORKER_ID` is set, so test runners don't load federation. A build run in one of these environments, such as `NODE_ENV=test vite build` for end-to-end tests, produces a bundle without federation. Set `MFE_VITE_NO_TEST_ENV_CHECK=true` to load the plugin there.

In build and dev manifests, each detected remote module's `remotes[].entry` contains the configured URL. Vite's remote configuration accepts entries by URL and has no version-based remote option. If the entry is missing or empty, the manifest uses `"*"`.

The manifest lists remote modules Vite detects through imports. When an app only loads a remote through a runtime wrapper such as `myLoader('catalog/Product')` calling `loadRemote`, that dependency can be absent from `remotes` even when `catalog` is configured.

## Preload hints with server-rendered documents

Client builds with Vite's `build.manifest` enabled (`true` or a custom path)
emit `.vite/mf-preload.json` in `build.outDir` whenever the host waits for
federation initialization and `build.modulePreload !== false`. Both options are
read from the client environment, so frameworks that enable `build.manifest`
per environment, not at the root, such as React Router, get the file too. This
works with both `hostInitInjectLocation: "html"` and `"entry"`, including builds
without an HTML asset (for example Nitro, custom SSR, or CMS templates). SSR
builds do not emit this file. Multiple federation configurations in one client
build contribute to the same file.

The file path is fixed, even when `build.manifest` is a custom path. Without
`build.manifest` the file is not emitted, while the plugin's HTML preload hints
are unchanged. Vite's `build.modulePreload: false` disables both the asset and
those hints.

```json
{
  "hostInit": ["assets/hostInit-abc.js", "assets/remoteEntry-def.js"],
  "remoteEntries": ["https://remote.example/remoteEntry.js"],
  "remoteManifests": ["https://other.example/mf-manifest.json"]
}
```

Read this file from the **client build** when rendering your document and emit
`<link rel="modulepreload" crossorigin href="…">` for each target. `hostInit`
contains bundle-relative chunk filenames: prepend your public asset base or CDN
URL. `remoteEntries` contains remote entry URLs as configured (including
root-relative URLs); use these unchanged. The lists use the same targets as the
plugin's HTML hints, but contain the entries of all pages instead of a single
one. They include transitive static imports, excluding lazy share providers.
They do not include exposed modules, remote chunks whose hashes are only known
to the remote build, nor React Router route modules, which React Router already
preloads for each document. If you use `experimental.renderBuiltUrl`, apply the
corresponding URL mapping in your renderer as well.

Only statically known module/ESM entry URLs are included. Unresolved relative
URLs, script remotes, and entries registered only at runtime are omitted.
Remotes registered by a manifest are listed in `remoteManifests` instead: emit
`<link rel="preload" as="fetch" crossorigin href="…">` for those. All lists are
deduplicated and may be empty.

For example, render the links in your server document's `<head>`:

```js
import { readFile } from 'node:fs/promises';

const targets = JSON.parse(
  await readFile('./dist/client/.vite/mf-preload.json', 'utf8')
);
const clientBase = '/application/'; // Match the client build's base.
const hrefs = new Set([
  ...targets.remoteEntries,
  ...targets.hostInit.map((file) => clientBase + file),
]);
const escapeAttr = (value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const preloadLinks = [...hrefs]
  .map((href) => `<link rel="modulepreload" crossorigin href="${escapeAttr(href)}">`)
  .join('');
// Insert preloadLinks in the server-rendered <head>.
```

These are fetch hints; the existing host initialization still runs before the
application entry.

## SSR runtime initialization

For applications with configured remotes, SSR entries and modules importing
`@module-federation/runtime` initialize the owning runtime before plain
`getInstance()` or `loadRemote()` calls run. Startup registers remotes and shares
without fetching remote entries or manifests, or requesting a root expose. Remote
loading stays lazy, including with `loaded-first`. Apps without remotes receive no
SSR host bootstrap. Cold development SSR follows the existing Vite 8+ support gate;
independent SSR builds are supported on Vite 5–8.

A remote the application registers at runtime with `init()` or `registerRemotes()`
under a configured remote's name or alias replaces that remote for `loadRemote()`
calls. Static `import "remote/expose"` statements keep using the configured entry.

Dependencies externalized by Vite keep Node's own runtime resolution. Their runtime
imports are not bound to the application's instance by this bootstrap.
Include runtime-consuming dependencies in Vite's `ssr.noExternal` when they need
to use the application's runtime instance.

## SSR entry loading strategy

SSR hosts can choose how HTTP ESM remote entries are evaluated during build and preview:

```ts
federation({
  name: "host",
  remotes: {
    // ...
  },
  ssrEntryLoader: {
    strategy: "vm",
  },
});
```

- `"temp-file"` (default) fetches the remote graph, rewrites imports to host-resolved shared packages, writes temporary files, and loads them with `import()`.
- `"vm"` evaluates the graph in memory with `vm.SourceTextModule` and resolves shared packages through the Module Federation share scope.

The `"vm"` strategy requires Node.js to run with `--experimental-vm-modules`. When unavailable, the loader warns once and falls back to `"temp-file"`. Vite 8 development uses `ModuleRunner`; this option primarily affects build and preview SSR entry loading.

`"vm"` evaluates each remote build in its own `vm.Context`, which gets the host's Node and federation globals but not other `__`-prefixed host globals. Builtins such as `Array` come from that context, so `instanceof` checks between host and remote values can fail.

`ssrEntryLoader` also accepts network and cache options:

```ts
federation({
  // ...
  ssrEntryLoader: {
    maxAgeMs: 60_000, // re-check each remote's manifest after 60s; omit to cache until process exit
    fetchTimeoutMs: 5_000, // per-request timeout, default 10s, 0 disables it
    fetchMaxBytes: 5 * 1024 * 1024, // per-response size limit, default 10 MiB, 0 disables it
  },
});
```

With `maxAgeMs`, a running host re-checks a remote's manifest on the next `loadRemote()` once that interval has elapsed, and picks up a redeploy at the same URL when the manifest version changes. Omit `maxAgeMs` to keep the loaded build until process exit.

`revalidate(name | manifestUrl | ssrUrl)` resets that one remote. `name` is the configured remote name, `manifestUrl` is the entry from `remotes` (for example `mf-manifest.json`), and `ssrUrl` is the SSR entry the runtime resolved (for example `remoteEntry.ssr.js`). The call drops this loader's caches for the remote and re-registers it, so the next `loadRemote()` reads the new manifest and snapshot. `revalidate()` with no argument resets every loaded remote. A module reference the host already holds stays on the previous build. Convention-resolved entries with no manifest still have no version for `maxAgeMs` to compare.

The SSR remote entry is emitted as `<filename base>.ssr.js` next to the browser entry, or under the exact name given by `ssrFilename`, and is advertised as `metaData.ssrRemoteEntry` in `mf-manifest.json`. It keeps `@module-federation/runtime`, `@module-federation/runtime-core` and `@module-federation/sdk` external by default so Node resolves them from the host. Hosts that cannot resolve those packages, such as a plain `@module-federation/enhanced` host using the SDK's reference Node loader, need a self-contained entry: opt the packages back in with Vite's `ssr.noExternal` (for example `ssr: { noExternal: true }`) on the remote.

## Runtime capability optimization

Runtime features that a build never uses can be removed at build time:

```ts
federation({
  name: "remote",
  exposes: {
    "./remote-app": "./src/App.vue",
  },
  disableRemote: true,
  disableShared: true,
  disableSnapshot: true,
});
```

- `disableRemote` removes remote-consumption support. Do not enable it when `remotes` are configured.
- `disableShared` removes shared-dependency support. Do not enable it when `shared` dependencies are configured.
- `disableSnapshot` removes snapshot support, including manifest-based remotes, preload, dynamic type hints, HMR, and devtools integration.

All three options default to `false`, except `disableSnapshot`, which defaults to `true` for Node/SSR builds. An explicitly configured Vite `define` value takes precedence over the corresponding option.

## Load the Remote App

In your host app, you can now import and use the remote app with **defineAsyncComponent**

file **host/src/App.vue**

```ts
<script setup lang="ts">
import { defineAsyncComponent } from "vue";
const RemoteMFE = defineAsyncComponent( 👈
  () => import("remote/remote-app")
);
</script>

<template>
  <RemoteMFE v-if="!!RemoteMFE" /> 👈
</template>
```

## Shared Tree Shaking

Shared Tree Shaking reduces shared dependency bundles to the exports used by the application.

```ts
federation({
  shared: {
    antd: {
      singleton: true,
      treeShaking: {
        mode: "runtime-infer", // or "server-calc"
        usedExports: ["Button", "Input"],
      },
    },
  },
  treeShakingDir: "independent-packages",
});
```

`runtime-infer` is useful for local development and falls back to the full dependency when the required exports are not available. `server-calc` is recommended for deployments because it can use aggregated export metadata from all consumers.

Use `eager: true` when a shared dependency must provide exports during module evaluation. For example, icon libraries may call `jsx()` at module scope before deferred singleton initialization completes. Configure the remote's React share as follows; discovered React subpaths such as `react/jsx-runtime` inherit this setting:

```ts
federation({
  shared: {
    react: { singleton: true, eager: true },
  },
});
```

This bundles the local fallback into the initial entry, so enable it only when synchronous evaluation requires it.

Do not combine `eager: true` with `treeShaking`; eager shared dependencies are bundled into the initial entry and cannot use the on-demand tree-shaking path. Choose eager loading for small dependencies, or tree shaking for larger dependencies such as component libraries.

A tree-shaken share is loaded asynchronously. Another shared library that reads it while being evaluated, for example `class X extends SharedBase` at module level, gets `undefined` and crashes with "Class extends value undefined". Leave `treeShaking` off for such a dependency.

With `server-calc`, the Vite build records the exports used by each application in its generated Module Federation metadata. A deployment service must then collect that metadata for all applications that share the same dependency and version, merge their `usedExports` lists, and use the resulting union to create one optimized secondary shared artifact. For example, if one application uses `Button` and another uses `Input`, the secondary artifact must contain both exports.

After creating the secondary artifact, the deployment service must publish it to a location accessible by consumers, such as a CDN, and update the remote Snapshot with the artifact's URL, unique name, and available tree-shaking status. Consumers use those Snapshot fields to decide whether the optimized artifact can satisfy their required exports and version.

This deployment step is separate from the local Vite build; the plugin only emits the metadata and runtime support needed by the service. If the Snapshot is not updated, the artifact cannot be fetched, the versions do not match, or the artifact does not provide all required exports, the runtime ignores the optimized artifact and safely loads the complete shared dependency instead.

## External runtime (`experiments`)

Share one `@module-federation/runtime-core` instance from the host so remotes do not bundle their own copy. Pair the flags — remotes with `externalRuntime` require a host that provides the global.

**Host:**

```ts
federation({
  name: "host",
  remotes: {
    remote: {
      type: "module",
      name: "remote",
      entry: "http://localhost:5176/remoteEntry.js",
    },
  },
  experiments: {
    provideExternalRuntime: true,
  },
});
```

**Remote:**

```ts
federation({
  name: "remote",
  filename: "remoteEntry.js",
  exposes: {
    "./App": "./src/App.tsx",
  },
  experiments: {
    externalRuntime: true,
  },
});
```

`provideExternalRuntime` injects a local runtime plugin that publishes `runtime-core` on `globalThis._FEDERATION_RUNTIME_CORE`. `externalRuntime` rewrites imports of `@module-federation/runtime-core` to read that global. A container that also `exposes` (e.g. a host consumed by its own remotes) may provide the runtime too, as long as exactly one container on the page does and it is loaded before any `externalRuntime` remote evaluates (a second provider is ignored with a `Detect multiple module federation runtime!` warning; a remote evaluated before the provider throws `_FEDERATION_RUNTIME_CORE is missing`).
The `externalRuntime` rewrite applies to the browser remote graph; SSR remote entries continue to resolve `@module-federation/runtime-core` from Node so they do not depend on the browser global.

## Host provides all shared (`experiments.hostProvidesAllShared`)

For topologies where **one host provides every shared dependency** and remotes only consume them, shared dependencies can be resolved by a native browser [import map](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/script/type/importmap) instead of the Module Federation runtime. No `loadShare` / prebuild glue is generated and `eager` is not needed: shared modules are ordinary static ES imports, so code that reads a shared value at module-evaluation time (`class X extends SharedBase`, decorator metadata) just works.

**Remote** (a container with `exposes`):

```ts
federation({
  name: "remote",
  exposes: { "./Button": "./src/Button.tsx" },
  shared: { react: {}, "react-dom": {}, "react/jsx-runtime": {} },
  experiments: { hostProvidesAllShared: true },
});
```

The remote build emits one fixed-name entry per expose (`./Button` → `Button.js`), keeps every shared key as a bare external import and writes a standard `mf-manifest.json` next to the entries, with no `remoteEntry` since there is no runtime container. `metaData.publicPath` comes from Vite's `base` (or `publicPath`); `auto` is inferred from the manifest URL by the host. Each entry adds `<link>` tags for its CSS without waiting for them, so a component can be unstyled for a moment.

**Host** (no `exposes`):

```ts
federation({
  name: "host",
  remotes: { remote: "https://cdn.example.com/remote/mf-manifest.json" },
  shared: { react: {}, "react-dom": {}, "react/jsx-runtime": {} },
  experiments: { hostProvidesAllShared: true },
});
```

The host emits one re-export chunk per shared key, which the bundler dedupes with the host's own imports, and injects a `<script type="importmap">` into `index.html` mapping each shared key to that chunk and each remote expose (`remote/Button`) to the entry listed in the manifest. A manifest may also be a path relative to the host root (for example `../remote/dist/mf-manifest.json`). A manifest that has a `remoteEntry` belongs to a Module Federation runtime remote and is rejected. The dev server serves the same map, pointing shared keys at virtual modules that resolve to the host's pre-bundled dependencies, so host and remotes share one instance in dev too.

A remote that imports an unshared subpath of a shared package (`rxjs/operators` with only `rxjs` shared) bundles a private copy of that package's internals; the remote build warns and names the key to add to `shared`.

`dts` keeps working through the manifest's `metaData.types`: a remote emits its types archive next to `mf-manifest.json` and a host referencing the manifest by URL consumes it from there.

Not supported in this mode, since the Module Federation runtime is not loaded: version negotiation and fallbacks, share aliasing (`request` / `shareKey`), `import: false`, runtime plugins, SSR, tree-shaking artifacts, `loadRemote` / runtime-registered remotes, and interop with webpack / rspack containers. Options that only the runtime or `remoteEntry.js` pipeline reads (for example `filename`, `shareStrategy`, `runtimePlugins`, `eager`, `requiredVersion`) are ignored; one warning names them. `singleton` needs no setting: every shared key has exactly one instance. The import map is fixed when the host is built, so a remote must keep its expose entry names stable across deploys. The inline import map changes with every host build; a strict CSP needs a nonce or hash for it.

## Native entry scan (`experiments.rolldownNativeScan`)

At startup the plugin follows the imports of your app's entries and `exposes` to find the shared packages and remotes they use. By default it reads and parses those files in JavaScript. On Vite 8, this flag lets Rolldown do that work natively, which starts the dev server faster in large apps:

```ts
federation({
  name: "host",
  remotes: { remote: "https://cdn.example.com/remote/mf-manifest.json" },
  shared: { react: {}, "react-dom": {} },
  experiments: { rolldownNativeScan: true },
});
```

The flag only applies to `vite dev`.

- The scan runs in a short-lived process, so its memory is released before your app is served. Starting that process takes about 50 ms: small apps start slightly slower with the flag, large ones much faster.
- **Vite 5–7** do not include Rolldown. The plugin warns and uses the JavaScript scan.
- If the native scan fails, the plugin warns and uses the JavaScript scan.
- As with the JavaScript scan, imports that only a Vite plugin can resolve are not followed.

The flag is experimental because it uses Rolldown's experimental `scan` API.

## Local remotes in the host's dev server (`experiments.localRemotes`)

`experiments.localRemotes` runs the Vite dev servers of remotes inside the host's, on the same port:

```ts
federation({
  name: "host",
  remotes: {
    catalog: { type: "module", name: "catalog", entry: "https://cdn.example.com/catalog/remoteEntry.js" },
    cart: { type: "module", name: "cart", entry: "https://cdn.example.com/cart/remoteEntry.js" },
  },
  dev: { remoteHmr: true },
  experiments: {
    // Directories with a `vite.config`, relative to the Vite root of the host.
    localRemotes: { catalog: "../catalog" },
  },
});
```

`vite dev` loads `catalog` from source and `cart` from its `entry`. Build and preview ignore the option. Local remotes need no CORS, `server.origin` or port settings.

- The host's Vite runs all local remotes, with the host's `mode`, `process.cwd()` and `process.env`.
- `base` and the address, `cors`, `allowedHosts`, `proxy` and `forwardConsole` settings of a remote's `server` do not apply. Add its proxies to the host.
- A local remote that other local remotes use is local for them too, when the host lists it. Their own `localRemotes` are ignored.
- SSR and types (`dts`) use the configured `entry`.
- `experimental.bundledDev`, `experiments.hostProvidesAllShared` and a host in middleware mode without `server.middlewareMode.server` are not supported.

## Chunk import map (`build.chunkImportMap`, Vite 8.1+)

With [`build.chunkImportMap`](https://vite.dev/config/build-options.html#build-chunkimportmap), an edited module renames only its own chunk, so the other chunks of a remote stay cached after a redeploy. Hosts and remotes can enable it independently of each other.

| Page | Loads |
| --- | --- |
| Chrome / Edge 133+, Safari 18.4+ | The chunks, through an import map that `remoteEntry.js` adds to the page |
| Firefox, older browsers, or a CSP that blocks the import map | Copies of the chunks that need no import map, without the caching benefit |

- Deploy the copies too. They are in the same directory, and add to the build size but not to the download size.
- With a CSP, set [`html.cspNonce`](https://vite.dev/config/shared-options.html#html-cspnonce) in the host. The import map uses that nonce, or the one of any other `<script>` in the page.
- When a page already has one build of a remote and loads another, the second one uses its copies.
- `mf-manifest.json` lists chunks that import other chunks as `async`, so `loadRemote()` requests them after `remoteEntry.js`, not alongside it.
- Not supported with `experimental.renderBuiltUrl` (Vite warns).
- Ignored in remotes with `experiments.hostProvidesAllShared` (with a warning) and in server builds, because Node.js has no import maps.

## Caching builds with Vite+ (`vp run`)

[Vite Task](https://viteplus.dev/guide/cache) tracks files and environment variables, not HTTP requests. A cached build that reads a remote over HTTP is replayed after the remote changes. Set `cache: false` on the task for:

- a host with `experiments.hostProvidesAllShared` and a manifest URL (the import map keeps the old exposes)
- `dts.consumeTypes.typesOnBuild: true` (the downloaded types stay old)
- a build that prerenders pages with remotes

Other builds can be cached, including a `hostProvidesAllShared` host that reads its manifest from a local path.

To cache a `hostProvidesAllShared` host with a manifest URL until the manifest changes, download the manifest in an uncached task and add the file to the inputs of the build:

```ts
import { defineConfig } from "vite-plus";

const manifest = "https://cdn.example.com/remote/mf-manifest.json";
const manifestCopy = "node_modules/.cache/remote-manifest.json";

export default defineConfig({
  // plugins: [federation({ remotes: { remote: manifest }, ... })],
  run: {
    tasks: {
      "remote-manifest": {
        command: `curl -fsS --create-dirs -o ${manifestCopy} ${manifest}`,
        cache: false,
      },
      build: {
        command: "vp build",
        dependsOn: ["remote-manifest"],
        cache: { input: [{ auto: true }, manifestCopy] },
      },
    },
  },
});
```

Keep the download in its own task: in `curl … && vp build`, the download is cached too.

## ⚠️ `codeSplitting` is managed by the plugin

Do not set `build.rollupOptions.output.codeSplitting` or
`build.rolldownOptions.output.codeSplitting` to `false` — it will be **ignored** (with a warning).
Module Federation requires chunk splitting so `runtimeInitStatus` and deferred `loadShare` wrappers stay isolated for correct bootstrap order. Eager `loadShare` wrappers are coalesced into one `loadShare-eager` chunk to reduce startup requests, on both Rolldown (Vite 8+) and Rollup (Vite 5–7).

Non-eager `loadShare` wrappers that reach their local `__prebuild__` fallback only through `import()` are merged into one `__loadShare__shared` chunk per `federation()` instance, with the shared-cache helpers included once. A wrapper that statically imports its local payload keeps its own chunk, since merging it could close a top-level-await cycle. `__prebuild__` fallbacks stay in separate lazily imported chunks, so a consumer never downloads its local copy when a peer already provides the share. The plugin warns at build time if a fallback ends up inside the merged chunk.

### `codeSplitting.groups` (Vite 8+ / Rolldown)

User groups are now **preserved**. The plugin installs its own federation groups at the highest priority and appends your groups below them, so your groups can only claim modules the federation groups didn't.

- No warning is emitted just for keeping your groups.
- If one of your existing groups sets a `priority` high enough to outrank the federation groups, it is **clamped** below them and the plugin warns once. This prevents those groups from capturing a `runtimeInit`/`loadShare` wrapper or the preload helper.

## ⚠️ `manualChunks` behavior depends on your Vite version

| Setting | Vite 5–7 (Rollup) | Vite 8+ (Rolldown) |
| --- | --- | --- |
| `manualChunks` (function) | **Composed as a fallback** — federation modules are claimed first, everything else falls through to your function | **Ignored** (warns) — move grouping to `codeSplitting.groups` |
| `manualChunks` (object) | **Ignored** (warns) — use the function form to compose | **Ignored** (warns) — move grouping to `codeSplitting.groups` |

On Vite 5–7, Rollup doesn't support `codeSplitting`, so the plugin isolates `runtimeInitStatus`, `loadShare`, and the preload helper via `manualChunks`. A user-provided **function** is called for any module the plugin doesn't claim; the **object** form isn't composed by the plugin and is ignored.

On Vite 8+, chunking is managed through `codeSplitting.groups` (see above), so `manualChunks` is removed — express your grouping as `codeSplitting.groups` instead, where user groups are preserved below the federation groups.

### So far so good 🎉

Now you are ready to use Module Federation in Vite!
