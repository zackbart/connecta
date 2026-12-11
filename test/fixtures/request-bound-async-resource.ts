import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";

export const requestToken = new AsyncLocalStorage<{ readonly signal: AbortSignal }>();
export const ownedByThisRequest = () => ({ signal: new AbortController().signal });

let effectFibers = 0;
export const effectFibersOnRequestBoundResources = () => effectFibers;

// Upstream: https://developers.cloudflare.com/workers/configuration/compatibility-flags/#bind-asynclocalstorage-snapshots-to-the-request a bound function called outside its request throws
const message = "Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.";

class RequestBoundAsyncResource extends AsyncResource {
  readonly #owner = requestToken.getStore();

  constructor(type: string, options?: ConstructorParameters<typeof AsyncResource>[1]) {
    super(type, options);
    if (type === "effect/Fiber") effectFibers += 1;
  }

  override runInAsyncScope<This, Result>(
    fn: (this: This, ...args: unknown[]) => Result,
    thisArg?: This,
    ...args: unknown[]
  ): Result {
    if (this.#owner) {
      try {
        void this.#owner.signal.aborted;
      } catch {
        throw new Error(message);
      }
    }
    return super.runInAsyncScope(fn, thisArg, ...args);
  }
}

const runtime = globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } };
const builtin = runtime.process.getBuiltinModule.bind(runtime.process);
runtime.process.getBuiltinModule = (name: string) =>
  name === "node:async_hooks" || name === "async_hooks"
    ? { ...(builtin(name) as object), AsyncResource: RequestBoundAsyncResource }
    : builtin(name);
