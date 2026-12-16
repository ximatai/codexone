import {
  Button,
  Group,
  Stack,
  Switch,
  Text,
  TextInput,
  Paper,
  Badge,
} from "@mantine/core";
import { useEffect, useState, type Ref } from "react";
import type { ManagedKey } from "./api";

function parseCents(raw: string) {
  if (raw === "") return null;
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)) return undefined;
  const [dollars, cents = ""] = raw.split(".");
  const value = Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
  return value > 0 ? value : undefined;
}

export function CliUsageSettings({
  item,
  disabled,
  save,
  onDirtyChange,
  controlRef,
}: {
  item: ManagedKey;
  disabled: boolean;
  save: (enabled: boolean, budget: number | null) => Promise<boolean>;
  onDirtyChange: (dirty: boolean) => void;
  controlRef: Ref<HTMLInputElement>;
}) {
  const initial = item.cliUsage?.monthlyBudgetCents;
  const initialAmount = initial == null ? "" : (initial / 100).toFixed(2);
  const [enabled, setEnabled] = useState(!!item.cliUsage);
  const [amount, setAmount] = useState(initialAmount);
  const cents = enabled ? parseCents(amount) : null;
  const changed = enabled !== !!item.cliUsage || (enabled && cents !== initial);
  useEffect(() => {
    onDirtyChange(changed);
    return () => onDirtyChange(false);
  }, [changed, onDirtyChange]);
  return (
    <Paper
      withBorder
      p="sm"
      radius="md"
      component="section"
      aria-label="CLI 费用设置"
    >
      <Stack gap="xs">
        <Group justify="space-between" gap="xs">
          <Text size="sm" fw={600} role="status">
            当前生效 ·{" "}
            {!item.cliUsage
              ? "CLI 费用查询已关闭"
              : initial == null
                ? "CLI 费用查询已开启，未设预算"
                : "月度参考预算 $" + initialAmount}
          </Text>
          {changed && (
            <Badge variant="light" color="orange">
              尚未保存
            </Badge>
          )}
        </Group>
        <Switch
          ref={controlRef}
          aria-label="允许 CLI 查看月度费用"
          label="允许 CLI 查看月度费用"
          disabled={disabled}
          description="仅此 Key 可查。按 UTC 自然月估算已计价文本的 API 等值费用，不含图片和未计价请求。"
          checked={enabled}
          onChange={(e) => setEnabled(e.currentTarget.checked)}
        />
        {enabled && (
          <>
            <TextInput
              label="月度参考预算（美元）"
              placeholder="留空表示不设预算"
              value={amount}
              disabled={disabled}
              inputMode="decimal"
              onChange={(e) => setAmount(e.currentTarget.value)}
              error={
                cents === undefined
                  ? "请输入 0.01 至 9999999.99，最多两位小数"
                  : undefined
              }
            />
            <Text size="xs" c="dimmed">
              预算仅供客户端提醒，网关不会因此限流。保存后在客户端配置向导复制配置，在
              Codex 0.178.0 及以上使用 /status 查看估算。
            </Text>
          </>
        )}
        {changed && (
          <Text size="xs" c="dimmed">
            保存 CLI 设置后，下方的名称和权限草稿仍会保留。
          </Text>
        )}
        {changed && (
          <Group>
            <Button
              size="xs"
              variant="light"
              disabled={disabled || cents === undefined}
              onClick={() => {
                if (cents !== undefined) void save(enabled, cents);
              }}
            >
              保存 CLI 设置
            </Button>
            <Button
              size="xs"
              variant="subtle"
              disabled={disabled}
              onClick={() => {
                setEnabled(!!item.cliUsage);
                setAmount(initialAmount);
              }}
            >
              撤销 CLI 修改
            </Button>
          </Group>
        )}
      </Stack>
    </Paper>
  );
}
