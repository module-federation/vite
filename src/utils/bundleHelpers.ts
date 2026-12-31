import type { CodeBundle, CodeChunk, OutputBundle } from './viteTypes';

export function isOutputChunk(chunk: CodeBundle[string]): chunk is CodeChunk {
  return chunk.type === 'chunk';
}

export function findRemoteEntryFile(filename: string, bundle: OutputBundle) {
  // The container is emitted with this exact `fileName`, so match it directly: matching
  // by `name` alone can pick a same-named expose chunk, which lacks the container's
  // `init`/`get`. The name heuristic stays as a fallback for hashed/dev filenames.
  const strippedName = filename.replace(/[\[\]]/g, '_').replace(/\.[^/.]+$/, '');
  let fallback: string | undefined;
  for (const fileData of Object.values(bundle)) {
    if (fileData.fileName === filename) return fileData.fileName;
    if (
      fallback === undefined &&
      (strippedName === fileData.name || fileData.name === 'remoteEntry')
    ) {
      fallback = fileData.fileName;
    }
  }
  return fallback;
}
