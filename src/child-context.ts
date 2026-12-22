import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks resource loading/session construction performed for a subagent. This is
 * async-context-local so concurrent top-level extension work is unaffected.
 *
 * The mark holds only while that load runs. Async context is inherited by every
 * timer and promise created inside it, including ones another extension's
 * factory or `session_start` arms in the child's load and that fire long after.
 * A parent session reloaded from such a callback would otherwise load this
 * extension as a child's, register no `Agent`, and leave the retired activation's
 * tool in place, whose captured `pi` throws "ctx is stale" on every call.
 */
const childSessionContext = new AsyncLocalStorage<{ loading: boolean }>();

export function inChildSessionContext(): boolean {
  return childSessionContext.getStore()?.loading === true;
}

export async function runInChildSessionContext<T>(fn: () => Promise<T>): Promise<T> {
  const mark = { loading: true };
  try {
    return await childSessionContext.run(mark, fn);
  } finally {
    mark.loading = false;
  }
}
