import type { QueryClient } from "@tanstack/react-query";
import { ManagementError } from "../../shared/management";

// Six overview queries share one SQLite reader. Keep unrelated reads and
// separate management sessions independent. React Query owns cancellation.
const readers = new WeakMap<
  QueryClient,
  { tail: Promise<void>; pending: number }
>();

export function overviewRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  return async ({
    client,
    signal,
  }: {
    client: QueryClient;
    signal: AbortSignal;
  }) => {
    signal.throwIfAborted();
    const reader = readers.get(client) ?? {
      tail: Promise.resolve(),
      pending: 0,
    };
    if (reader.pending >= 6)
      throw new ManagementError(429, "usage_query_capacity");
    readers.set(client, reader);
    reader.pending++;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const result = reader.tail.then(() => {
      deadline.throwIfAborted();
      return read(deadline);
    });
    reader.tail = result.then(
      () => {},
      () => {},
    );
    try {
      return await result;
    } finally {
      reader.pending--;
    }
  };
}
