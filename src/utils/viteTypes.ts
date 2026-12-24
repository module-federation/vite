import type { Environment, Rollup } from 'vite';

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

type AnyModuleInfo = Partial<Pick<Rollup.ModuleInfo, 'isEntry' | 'importers' | 'dynamicImporters'>>;
export type Vite8ModuleInfo = AnyModuleInfo & { implicitlyLoadedAfterOneOf?: undefined };
// Vite 5-7 compatibility: only Rollup reports this.
export type Vite7ModuleInfo = AnyModuleInfo & { implicitlyLoadedAfterOneOf: readonly string[] };
export type ModuleInfo = Vite8ModuleInfo | Vite7ModuleInfo;

export type RunnerInvokeResult = { result: unknown } | { error: { message: string } };
