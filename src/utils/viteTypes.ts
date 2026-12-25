import type {
  ESBuildOptions,
  Environment,
  OxcOptions,
  Plugin,
  ResolvedConfig,
  Rolldown,
  Rollup,
  ViteDevServer,
} from 'vite';

interface ConfigHook {
  environment?: undefined;
}
interface EnvironmentHook {
  environment: Pick<Environment, 'name'> & { config: Partial<Environment['config']> };
}

export interface Vite8HookMeta {
  viteVersion: string;
  rolldownVersion: string;
}
export type Vite8HookContext = (ConfigHook | EnvironmentHook) & { meta?: Vite8HookMeta };

// Vite 7 compatibility: Rollup instead of Rolldown.
export interface Vite7HookMeta {
  viteVersion: string;
  rolldownVersion?: undefined;
}
export type Vite7HookContext = (ConfigHook | EnvironmentHook) & { meta?: Vite7HookMeta };

// Vite 6 compatibility: hooks do not report any version.
export interface Vite6HookMeta {
  viteVersion?: undefined;
  rolldownVersion?: undefined;
}
export type Vite6HookContext = (ConfigHook | EnvironmentHook) & { meta?: Vite6HookMeta };

// Vite 5 compatibility: like Vite 6, but no hook has an environment.
export type Vite5HookMeta = Vite6HookMeta;
export type Vite5HookContext = ConfigHook & { meta?: Vite5HookMeta };

export type HookMeta = Vite8HookMeta | Vite7HookMeta | Vite6HookMeta | Vite5HookMeta;
export type HookContext = Vite8HookContext | Vite7HookContext | Vite6HookContext | Vite5HookContext;

type AtLeast<T, K extends keyof T> = Pick<T, K> & Partial<Omit<T, 'modules' | 'viteMetadata'>>;

export type OutputAsset = AtLeast<Rollup.OutputAsset, 'type' | 'fileName'>;
export type OutputChunk = AtLeast<Rollup.OutputChunk, 'type' | 'fileName' | 'dynamicImports'> & {
  modules: Record<string, unknown>;
  viteMetadata?: Partial<Rollup.OutputChunk['viteMetadata']>;
};
export type OutputBundle = Record<string, OutputAsset | OutputChunk>;

export type CodeChunk = AtLeast<Rollup.OutputChunk, 'type' | 'fileName' | 'code'> &
  Partial<Pick<OutputChunk, 'modules'>>;
export type CodeBundle = Record<string, OutputAsset | CodeChunk>;

type AnyOutputFile = Partial<Omit<OutputAsset, 'type'> & Omit<CodeChunk, 'type'>> & {
  type?: string;
};
export type Vite8OutputFile = AnyOutputFile & {
  implicitlyLoadedBefore?: undefined;
  referencedFiles?: undefined;
};
// Vite 5-7 compatibility: only Rollup reports these.
export type Vite7OutputFile = AnyOutputFile & {
  implicitlyLoadedBefore: string[];
  referencedFiles: string[];
};
export type OutputFile = Vite8OutputFile | Vite7OutputFile;

type AnyModuleInfo = Pick<
  Rollup.ModuleInfo,
  'id' | 'isEntry' | 'importers' | 'dynamicImporters' | 'importedIds' | 'dynamicallyImportedIds'
>;
export type Vite8ModuleInfo = AnyModuleInfo & {
  implicitlyLoadedAfterOneOf?: undefined;
  importedIdResolutions?: undefined;
  dynamicallyImportedIdResolutions?: undefined;
};
// Vite 5-7 compatibility: only Rollup reports these.
export type Vite7ModuleInfo = AnyModuleInfo & {
  implicitlyLoadedAfterOneOf: readonly string[];
  importedIdResolutions: ModuleResolution[];
  dynamicallyImportedIdResolutions: ModuleResolution[];
};
export type ModuleInfo = Vite8ModuleInfo | Vite7ModuleInfo;
export type ModuleResolution = Pick<Rollup.ResolvedId, 'id' | 'external'>;

export type ChunkingContext = { getModuleInfo(id: string): ModuleInfo | null };

export type Vite8OutputOptions = Rolldown.OutputOptions;
// Vite 5-7 compatibility: Rollup rejects `codeSplitting` and also takes an object as `manualChunks`.
export type Vite7OutputOptions = Omit<Vite8OutputOptions, 'codeSplitting' | 'manualChunks'> & {
  readonly codeSplitting?: Vite8OutputOptions['codeSplitting'];
  manualChunks?: Vite8OutputOptions['manualChunks'] | Record<string, string[]>;
};
export type CodeSplittingGroup = NonNullable<
  Extract<Vite8OutputOptions['codeSplitting'], object>['groups']
>[number];

export type Vite8JsxOptions = Pick<OxcOptions, 'jsx'> & {
  jsxImportSource?: undefined;
  jsxDev?: undefined;
};
// Vite 5-7 compatibility: esbuild transforms JSX instead of Oxc.
export type Vite7JsxOptions = Pick<ESBuildOptions, 'jsx' | 'jsxImportSource' | 'jsxDev'>;
export type JsxOptions = Vite8JsxOptions | Vite7JsxOptions;

export type Vite8Config = ResolvedConfig;
// Vite 5-7 compatibility: the build has no `rolldownOptions`.
export type Vite7Config = Omit<ResolvedConfig, 'build'> & {
  build: Omit<ResolvedConfig['build'], 'rolldownOptions'> & { rolldownOptions?: undefined };
};
// Vite 5 compatibility: there are no environments.
export type Vite5Config = Omit<Vite7Config, 'environments'> & { environments?: undefined };
export type ViteConfig = Vite8Config | Vite7Config | Vite5Config;

export type Vite8DevServer = ViteDevServer;
// Vite 5 compatibility: there are no environments.
export type Vite5DevServer = Omit<ViteDevServer, 'environments'> & { environments?: undefined };
export type DevServer = Vite8DevServer | Vite5DevServer;

export type RunnerInvokeResult = { result: unknown } | { error: { message: string } };

// Vite 5-7 compatibility: `Plugin` only describes the installed Vite version.
type VersionedArg<T> = T extends ViteDevServer
  ? DevServer
  : T extends ResolvedConfig
    ? ViteConfig
    : T extends Rollup.ModuleInfo
      ? ModuleInfo
      : T;
type VersionedContext<T, Meta> = Omit<T, 'environment' | 'meta'> &
  HookContext & { meta: Omit<Meta, keyof HookMeta> };
type VersionedThis<T> = T extends { meta: infer Meta }
  ? T extends { environment: unknown }
    ? VersionedContext<T, Meta> & (Pick<T, 'environment'> | ConfigHook)
    : // Vite 5-6 compatibility: hooks without an environment are called without `this`.
        VersionedContext<T, Meta> | undefined
  : T;
type VersionedHook<T> = T extends (this: infer This, ...args: infer Args) => infer Result
  ? (this: VersionedThis<This>, ...args: { [K in keyof Args]: VersionedArg<Args[K]> }) => Result
  : T extends { handler: infer Handler }
    ? Omit<T, 'handler'> & { handler: VersionedHook<Handler> }
    : T;
export type VitePlugin = { [K in keyof Plugin]: VersionedHook<Plugin[K]> };
