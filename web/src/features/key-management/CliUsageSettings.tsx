import { Button, Group, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useState } from "react";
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
}: {
  item: ManagedKey;
  disabled: boolean;
  save: (enabled: boolean, budget: number | null) => Promise<boolean>;
}) {
  const initial = item.cliUsage?.monthlyBudgetCents;
  const [enabled, setEnabled] = useState(!!item.cliUsage);
  const [amount, setAmount] = useState(
    initial == null ? "" : (initial / 100).toFixed(2),
  );
  const cents = enabled ? parseCents(amount) : null;
  const changed = enabled !== !!item.cliUsage || (enabled && cents !== initial);
  return (
    <Stack gap="xs">
      <Switch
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
            预算仅供客户端提醒，达到后仍可使用。保存后在客户端配置向导复制配置，在
            Codex 0.178.0 及以上使用 /status 查看估算。
          </Text>
        </>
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
          <Text size="xs" c="dimmed">
            单独保存后生效
          </Text>
        </Group>
      )}
    </Stack>
  );
}
