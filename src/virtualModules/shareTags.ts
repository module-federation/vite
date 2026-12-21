// Infixes marking a generated virtual module's role, and with it the chunk it
// lands in. A leaf module so anything that produces or matches one can import it
// without pulling in the generators.

export const LOAD_SHARE_TAG = '__loadShare__';

/** A share's local copy. Reachable only through `import()`, so it stays lazy. */
export const PREBUILD_TAG = '__prebuild__';

// Hook filter for every generated id. Vite 5-7 compatibility: Vite ignores hook filters before
// 6.3, so the handlers behind this filter still check the id themselves.
export const FEDERATION_ID_RE = /virtual:mf|__(?:loadShare|loadRemote|prebuild)__/;
