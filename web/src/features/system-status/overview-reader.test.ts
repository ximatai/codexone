import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { overviewRead } from "./overview-reader";

it("serializes overview reads, skips cancelled work and continues after failure", async () => {
  const client = new QueryClient();
  const { signal } = new AbortController();
  const cancelled = new AbortController();
  let fail!: (error: Error) => void;
  const blocked = new Promise<void>((_, reject) => {
    fail = reject;
  });
  const first = overviewRead(() => blocked)({ client, signal });
  const read = vi.fn(async () => "ok");
  const skipped = overviewRead(read)({ client, signal: cancelled.signal });
  const last = overviewRead(read)({ client, signal });
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
  cancelled.abort();
  fail(new Error("busy"));
  await expect(first).rejects.toThrow("busy");
  await expect(skipped).rejects.toMatchObject({ name: "AbortError" });
  await expect(last).resolves.toBe("ok");
  expect(read).toHaveBeenCalledTimes(1);
});
