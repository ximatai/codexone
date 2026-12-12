import styles from "./overview.module.css";
import { Badge, Button, Group, Paper, Stack, Text } from "@mantine/core";
import { Link } from "react-router";
import { PrivateName } from "../../shared/privacy-mask";
import { accountName } from "../../shared/account-presentation";
import { localTime } from "../../shared/presentation";
import { duration } from "../usage/format";
import type { Account } from "../account-management/api";
import { available, recoveryEvents } from "../account-management/pool";
import type { DailyBucket } from "./round2-api";

export type PoolStatus = { ready?: boolean; accounts?: Account[] };
export function ServiceSummary({
  pool,
  today,
  active,
  latency,
}: {
  pool: PoolStatus;
  today?: DailyBucket;
  active?: number;
  latency?: {
    samples: number;
    p95Milliseconds: number | null;
    truncated: boolean;
  };
}) {
  const completed = today
    ? today.succeeded + today.failed + today.cancelled
    : 0;
  const ready = pool.accounts?.filter(available).length;
  const next = recoveryEvents(pool.accounts ?? [], Date.now() / 1000).find(
    (e) => !e.stale && !e.blocked,
  );
  const alerts = pool.accounts?.filter(
    (a) =>
      a.observability?.health.authenticationRejected ||
      a.observability?.health.cooldownCount ||
      a.authorization === "requires_auth",
  ).length;
  const stats = [
    {
      label: "服务状态",
      value: pool.ready == null ? "—" : pool.ready ? "就绪" : "未就绪",
      note: "以网关就绪探测为准",
    },
    {
      label: "预计可用账号",
      value: pool.accounts?.length ? ready + " / " + pool.accounts.length : "—",
      note: "按授权状态和新鲜额度估算，模型可能另有约束",
    },
    {
      label: "当前请求",
      value: active == null ? "—" : active === 200 ? "200+" : String(active),
      note: "按当前在途记录计数，最多 200 条",
    },
    {
      label: "今日成功率",
      value:
        today && completed
          ? ((100 * today.succeeded) / completed).toFixed(1) + "%"
          : "—",
      note: "今日成功数占已结束请求的比例，分母包含失败和取消",
    },
    {
      label: "今日首 Token P95",
      value:
        latency?.p95Milliseconds == null
          ? "—"
          : duration(latency.p95Milliseconds),
      note:
        (latency?.truncated
          ? "最近 10,000 条已结束的对话生成请求中，"
          : "今日对话生成请求中，") +
        (latency?.samples ?? 0) +
        " 条成功请求有首 Token 观测",
    },
  ];
  return (
    <Paper withBorder p="md" component="section" aria-label="今日网关概况">
      <Stack gap="sm">
        <div className={styles.summaryGrid}>
          {stats.map((stat) => (
            <div key={stat.label} title={stat.note} tabIndex={0}>
              <Text size="xs" c="dimmed">
                {stat.label}
              </Text>
              <Text
                fz="xl"
                fw={650}
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {stat.value}
              </Text>
            </div>
          ))}
        </div>
        <Group gap="xs" justify="space-between">
          <Group gap="xs" className={styles.summaryEvents}>
            {!!alerts && (
              <Badge color="orange" variant="light">
                {alerts} 个账号需关注
              </Badge>
            )}
            {next && (
              <Text size="xs" c="dimmed">
                下次变动 ·{" "}
                <PrivateName>{accountName(next.id, pool.accounts)}</PrivateName>{" "}
                · {next.label} · {localTime(next.at)}
              </Text>
            )}
            {latency?.truncated && (
              <Text size="xs" c="dimmed">
                首 Token 取最近 10,000 条已结束对话中的可用样本
              </Text>
            )}
          </Group>
          <Group gap={4}>
            <Button
              component={Link}
              to="/accounts"
              variant="subtle"
              size="compact-xs"
            >
              查看账号池
            </Button>
            <Button
              component={Link}
              to="/usage?view=performance"
              variant="subtle"
              size="compact-xs"
            >
              查看性能
            </Button>
            <Button
              component={Link}
              to="/usage?view=faults"
              variant="light"
              size="compact-xs"
            >
              诊断异常
            </Button>
          </Group>
        </Group>
      </Stack>
    </Paper>
  );
}
