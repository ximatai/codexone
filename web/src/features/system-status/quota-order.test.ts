import { expect, it } from "vitest";
import type { Account } from "../account-management/api";
import { compareQuotaAccounts } from "./quota-order";

it("groups by administrative mode, then natural alias, creation time and stable ID", () => {
  function account(
    id: string,
    displayName: string | null,
    mode: Account["mode"] = "enabled",
    createdAtUnixSeconds = 1,
  ): Account {
    return {
      id,
      displayName,
      mode,
      createdAtUnixSeconds,
      authorization: "ready",
      revision: 1,
      credentialVersion: 1,
    };
  }
  const input = [
    account("offline", "账号 1", "disabled"),
    account("blank", "  "),
    account("ten", "账号 10"),
    account("drain", "账号 1", "draining"),
    account("later", "账号 2", "enabled", 2),
    account("b", "账号 2"),
    account("a", "账号 2"),
  ];
  const expected = ["a", "b", "later", "ten", "blank", "drain", "offline"];
  expect(
    input
      .slice()
      .sort(compareQuotaAccounts)
      .map((a) => a.id),
  ).toEqual(expected);
  input.reverse();
  Object.assign(input[0], { authorization: "requires_auth", inFlight: 16 });
  expect(input.sort(compareQuotaAccounts).map((a) => a.id)).toEqual(expected);
});
