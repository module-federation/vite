import type { Environment, Rollup } from 'vite';

export interface HookContext {
  // Vite 5 compatibility: hooks have no environment.
  environment?: { name?: string; config?: Partial<Environment['config']> };
  meta?: Partial<Rollup.PluginContextMeta>;
}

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

export type OutputFile = Partial<Omit<OutputAsset, 'type'> & Omit<CodeChunk, 'type'>> & {
  type?: string;
  implicitlyLoadedBefore?: string[];
  referencedFiles?: string[];
};

export type RunnerInvokeResult = { result: unknown } | { error: { message: string } };
