import styles from "./overview.module.css";
import { Button, Group, Popover, Stack, Text } from "@mantine/core";
import { IconAlertTriangle, IconDots } from "@tabler/icons-react";
import { useContext } from "react";
import { createPortal } from "react-dom";
import { HeaderSlot } from "../../shared/header-slot";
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
      short: "可用账号",
      to: "/accounts",
      value: pool.accounts?.length ? ready + " / " + pool.accounts.length : "—",
      note: "按授权状态和新鲜额度估算，模型可能另有约束",
    },
    {
      label: "当前请求",
      short: "进行中",
      value: active == null ? "—" : active === 200 ? "200+" : String(active),
      note: "按当前在途记录计数，最多 200 条",
    },
    {
      label: "今日成功率",
      to: "/usage?view=faults",
      value:
        today && completed
          ? ((100 * today.succeeded) / completed).toFixed(1) + "%"
          : "—",
      note: "今日成功数占已结束请求的比例，分母包含失败和取消",
    },
    {
      label: "今日首 Token P95",
      short: "首 Token P95",
      to: "/usage?view=performance",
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
  const slot = useContext(HeaderSlot);
  const summary = (
    <section aria-label="今日网关概况" className={styles.summary}>
      {stats.map((stat, index) => {
        const content = (
          <>
            <span className={styles.statLabel}>{stat.short ?? stat.label}</span>
            <strong>{stat.value}</strong>
          </>
        );
        if (index === 0)
          return (
            <span
              key={stat.label}
              className={styles.ready}
              data-ready={pool.ready}
              title={stat.note}
              aria-label={stat.label + " " + stat.value}
            >
              {stat.value}
            </span>
          );
        return stat.to ? (
          <Link
            key={stat.label}
            className={styles.stat}
            to={stat.to}
            title={stat.note}
          >
            {content}
          </Link>
        ) : (
          <span key={stat.label} className={styles.stat} title={stat.note}>
            {content}
          </span>
        );
      })}
      <Popover
        width="min(320px, 92vw)"
        position="bottom-end"
        withArrow
        shadow="md"
        trapFocus
        withinPortal
      >
        <Popover.Target>
          <button
            type="button"
            className={styles.detailsButton}
            data-alert={!!alerts || undefined}
            aria-label={
              alerts ? alerts + " 个账号需关注，查看网关详情" : "查看网关详情"
            }
          >
            {alerts ? (
              <>
                <IconAlertTriangle size={14} aria-hidden="true" />
                <span>{alerts}</span>
                <span className={styles.alertText}> 个账号需关注</span>
              </>
            ) : (
              <IconDots size={18} aria-hidden="true" />
            )}
          </button>
        </Popover.Target>
        <Popover.Dropdown className={styles.statusDetails}>
          <Stack gap="xs">
            {stats.map((stat) => (
              <div key={stat.label}>
                <Group justify="space-between">
                  <Text size="sm">{stat.label}</Text>
                  <Text size="sm" fw={600}>
                    {stat.value}
                  </Text>
                </Group>
                <Text size="xs" c="dimmed">
                  {stat.note}
                </Text>
              </div>
            ))}
            {!!alerts && (
              <Text size="sm" c="orange">
                {alerts} 个账号需关注
              </Text>
            )}
            {next && (
              <Text size="xs" className="wrap-anywhere">
                下次变动 ·{" "}
                <PrivateName>{accountName(next.id, pool.accounts)}</PrivateName>{" "}
                · {next.label} · {localTime(next.at)}
              </Text>
            )}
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
          </Stack>
        </Popover.Dropdown>
      </Popover>
    </section>
  );
  return slot ? createPortal(summary, slot) : summary;
}
