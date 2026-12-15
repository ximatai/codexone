import { Paper, Stack, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import {
  assessKeyAnomalies,
  collectKeySnapshot,
  keyAnomalyFreshness,
} from "./key-anomalies";
import { keySummaryName } from "./KeyResults";
import type { KeySummaryReport } from "./round2-api";

export function KeyAnomalyReminders({
  report,
  sampledAt,
  now,
}: {
  report: KeySummaryReport;
  sampledAt: number;
  now: number;
}) {
  const [startedAt] = useState(() => Math.floor(Date.now() / 1000));
  const [history, setHistory] = useState<ReturnType<typeof collectKeySnapshot>>(
    [],
  );
  const fresh =
    sampledAt >= startedAt &&
    sampledAt <= now &&
    now - sampledAt <= keyAnomalyFreshness;

  useEffect(() => {
    setHistory((previous) =>
      fresh ? collectKeySnapshot(previous, report, sampledAt) : [],
    );
  }, [fresh, report, sampledAt]);

  const assessment = assessKeyAnomalies(history);
  const ready = fresh && assessment.state === "ready";
  const rows = new Map(report.keys.map((row) => [row.keyID, row]));
  const alerts = ready
    ? assessment.reports.filter(
        ({ keyID, revision }) => rows.get(keyID)?.revision === revision,
      )
    : [];
  return (
    <Paper component="section" aria-label="Key 异常提醒" withBorder p="md">
      <Stack gap={4}>
        <Title order={3} size="h5">
          Key 异常提醒
        </Title>
        {!ready ? (
          <Text size="xs" c="dimmed">
            正在积累本页观测。至少需要同一业务日内连续约 1 小时的快照。
          </Text>
        ) : (
          <>
            <Text size="xs" c="dimmed">
              比较最近约 15 分钟与此前约 45
              分钟。失败率按新增成功和失败终态计算。
            </Text>
            {!alerts.length && (
              <Text size="sm">
                {assessment.comparable || assessment.cacheComparable
                  ? "在样本充足的维度未触发提醒。"
                  : "Key 活动样本不足，暂不判断异常。"}
              </Text>
            )}
            {!assessment.cacheComparable && (
              <Text size="xs" c="dimmed">
                当前缺少完整或足量的缓存计量，无法比较缓存命中率。
              </Text>
            )}
            {alerts.map(({ keyID, observations }) => (
              <Text key={keyID} size="sm">
                <strong>{keySummaryName(rows.get(keyID)!)}</strong> ·{" "}
                {observations.join("；")}
              </Text>
            ))}
          </>
        )}
      </Stack>
    </Paper>
  );
}
