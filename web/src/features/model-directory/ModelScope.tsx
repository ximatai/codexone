import { Alert, MultiSelect, Radio, Stack, Text } from "@mantine/core";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { accountBlock } from "../account-management/pool";
import type { Account } from "../account-management/api";
import { routeStatus, discovery } from "./AvailabilityMatrix";
import type { Directory } from "./api";

export type ScopeDraft = { automatic: boolean; ids: string[] };
export function ScopeSummary({
  retired,
  ids,
  accounts,
  model,
  now,
}: {
  retired: boolean;
  ids: string[];
  accounts?: Account[];
  model: string;
  now: number;
}) {
  const masked = usePrivacyMask();
  const fixed =
    !masked &&
    ids.length === 1 &&
    accounts?.find((a) => a.id === ids[0])?.displayName;
  const status = accounts && routeStatus(ids, accounts, model, now);
  const mode =
    ids.length === 0 ? "自动调度" : ids.length === 1 ? "固定账号" : "指定账号";
  if (retired)
    return (
      <Text size="xs" c="dimmed">
        已保存 · {fixed || mode}
      </Text>
    );
  return (
    <Text size="xs" c={status?.count === 0 ? "orange" : "dimmed"}>
      {fixed || mode} ·{" "}
      {status
        ? status.count
          ? `可选账号 ${status.count}/${status.total}`
          : `暂无可选账号（${status.reason}）`
        : "账号状态未核实"}
    </Text>
  );
}

export function ScopeFields({
  value,
  onChange,
  accounts,
  model,
  directory,
  now,
}: {
  value: ScopeDraft;
  onChange: (v: ScopeDraft) => void;
  accounts?: Account[];
  model?: string;
  directory: Directory;
  now: number;
}) {
  const masked = usePrivacyMask();
  const choices = (accounts ?? []).map((a, i) => ({
    value: a.id,
    label:
      (masked ? `账号 ${i + 1}` : a.displayName || a.id) +
      " · " +
      (accountBlock(a) ??
        (model
          ? (discovery(directory, a, model, now)?.[0] ?? "未核实")
          : "状态正常")),
  }));
  for (const id of value.ids)
    if (!choices.some((c) => c.value === id))
      choices.push({ value: id, label: "原账号（未读取）" });
  const ids = value.automatic ? [] : value.ids;
  const status =
    accounts && model !== undefined
      ? routeStatus(ids, accounts, model, now)
      : undefined;
  return (
    <Stack gap="xs">
      <Radio.Group
        label="新请求的账号范围"
        value={value.automatic ? "auto" : "selected"}
        onChange={(mode) => onChange({ ...value, automatic: mode === "auto" })}
      >
        <Stack gap="xs" mt="xs">
          <Radio
            value="auto"
            label="自动调度"
            description="按账号池策略选择，包含未来启用的账号。"
          />
          <Radio
            value="selected"
            label="指定账号"
            description="只选一个即固定到该账号。"
          />
        </Stack>
      </Radio.Group>
      {!value.automatic && (
        <MultiSelect
          label="允许使用的账号"
          placeholder="选择一个或多个账号"
          data={choices}
          value={value.ids}
          onChange={(ids) => onChange({ ...value, ids })}
          searchable
        />
      )}
      {!value.automatic && !ids.length ? (
        <Text size="xs" c="orange">
          请选择至少一个账号。
        </Text>
      ) : status?.count === 0 ? (
        <Alert color="orange">
          暂无可选账号（{status.reason}）。保存后仍无法接收新请求。
        </Alert>
      ) : (
        <Text size="xs" c="dimmed">
          账号范围不保证上游支持此模型。已有会话的归属不会迁移。
        </Text>
      )}
    </Stack>
  );
}
