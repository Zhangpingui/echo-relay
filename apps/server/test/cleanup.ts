import type { TestContext } from "node:test";

const resources = new WeakMap<TestContext, AsyncDisposableStack>();

// node:test runs after hooks in registration order and stops on the first
// failure. Release each resource before its parent, including on failed tests.
// In particular, Windows cannot remove a directory containing an open SQLite DB.
export function deferCleanup(t: TestContext, dispose: () => void | Promise<void>) {
  let stack = resources.get(t);
  if (!stack) {
    const created = new AsyncDisposableStack();
    resources.set(t, created);
    t.after(() => created.disposeAsync());
    stack = created;
  }
  stack.defer(dispose);
}
