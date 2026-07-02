import { AsyncLocalStorage } from 'node:async_hooks';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

// extraHeadersStorage carries per-call HTTP headers through the async call
// chain so they can be merged into outgoing requests by the fetch wrapper
// without touching the (cached) transport construction.
const extraHeadersStorage = new AsyncLocalStorage<Record<string, string>>();

/**
 * Runs `fn` inside an async context that exposes `headers` to
 * {@link createExtraHeadersFetch}. When `headers` is empty/absent the
 * function runs directly without entering the context, keeping the
 * zero-overhead path for the common case.
 */
export function runWithExtraHeaders<T>(
  headers: Readonly<Record<string, string>> | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!headers || Object.keys(headers).length === 0) {
    return fn();
  }
  // Copy so callers can't mutate the live store mid-flight.
  return extraHeadersStorage.run({ ...headers }, fn);
}

/** Returns the per-call extra headers active for the current async context. */
export function getExtraHeaders(): Record<string, string> | undefined {
  return extraHeadersStorage.getStore();
}

/**
 * Wraps `baseFetch` (or the global `fetch` when omitted) so that every
 * outgoing HTTP request picks up headers stored in the current
 * {@link AsyncLocalStorage} context. Headers set here override any
 * header of the same name supplied via `init.headers`, matching the
 * "per-call context wins" contract.
 */
export function createExtraHeadersFetch(baseFetch?: FetchLike): FetchLike {
  return async (input, init) => {
    const extra = getExtraHeaders();
    const effectiveInit = init ?? {};
    if (!extra || Object.keys(extra).length === 0) {
      return baseFetch ? baseFetch(input, effectiveInit) : fetch(input, effectiveInit);
    }
    const mergedHeaders = new Headers(effectiveInit.headers);
    for (const [key, value] of Object.entries(extra)) {
      mergedHeaders.set(key, value);
    }
    const mergedInit: RequestInit = { ...effectiveInit, headers: mergedHeaders };
    return baseFetch ? baseFetch(input, mergedInit) : fetch(input, mergedInit);
  };
}
