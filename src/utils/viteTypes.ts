import type { Environment, Rollup } from 'vite';

type HookMeta =
  // Vite 5-6 compatibility: hooks do not report any version.
  | { viteVersion?: undefined; rolldownVersion?: undefined }
  // Vite 7 compatibility: Rollup instead of Rolldown.
  | { viteVersion: string; rolldownVersion?: undefined }
  | { viteVersion: string; rolldownVersion: string };

type HookEnvironment =
  // `config` hooks run without an environment. Vite 5 compatibility: so do all other hooks.
  | { environment?: undefined }
  | { environment: Pick<Environment, 'name'> & { config: Partial<Environment['config']> } };

export type HookContext = HookEnvironment & { meta?: HookMeta };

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

type RollupChunkLinks =
  // Vite 5-7 compatibility: only Rollup reports these.
  | { implicitlyLoadedBefore: string[]; referencedFiles: string[] }
  | { implicitlyLoadedBefore?: undefined; referencedFiles?: undefined };

export type OutputFile = Partial<Omit<OutputAsset, 'type'> & Omit<CodeChunk, 'type'>> & {
  type?: string;
} & RollupChunkLinks;

export type RunnerInvokeResult = { result: unknown } | { error: { message: string } };
