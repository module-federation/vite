type HookLike<TThis, TArgs extends unknown[], TResult> =
  | ((this: TThis, ...args: TArgs) => TResult)
  | { handler: (this: TThis, ...args: TArgs) => TResult };

// Bundlers always pass every hook option; a test only gives the ones it needs.
type TestArgs<TArgs extends unknown[]> = TArgs extends [...infer TRest, infer TOptions]
  ? [...TRest, options?: Partial<TOptions>]
  : TArgs;

export function getHookHandler<TThis, TArgs extends unknown[], TResult>(
  hook: HookLike<TThis, TArgs, TResult> | undefined
): ((this: TThis, ...args: TArgs) => TResult) | undefined {
  return typeof hook === 'function' ? hook : hook?.handler;
}

export function callHook<TThis, TArgs extends unknown[], TResult>(
  hook: HookLike<TThis, TArgs, TResult> | undefined,
  thisArg: TThis,
  ...args: TestArgs<TArgs>
): TResult | undefined {
  const handler = getHookHandler(hook);
  return handler?.call(thisArg, ...(args as unknown as TArgs));
}
