import { overviewRead } from "../system-status/overview-reader";
import { Alert, Anchor, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { request } from "../../shared/management";
import { z } from "../../shared/schema";
import type { Account } from "../account-management/api";
import { fetchKeys } from "../key-management/api";
import { fetchDirectory } from "./api";
import { scopeOf, routeStatus, keyBlock } from "./AvailabilityMatrix";

export function ModelAlerts({
  accounts,
  active,
}: {
  accounts: Account[];
  active: boolean;
}) {
  const options = {
    enabled: active,
    refetchInterval: active ? 60000 : (false as const),
    staleTime: 30000,
  };
  const directory = useQuery({
    ...options,
    queryKey: ["model-directory"],
    queryFn: ({ signal }) => fetchDirectory(signal),
  });
  const keys = useQuery({
    ...options,
    enabled: active && !!directory.data,
    queryKey: ["catalog-compatibility-keys"],
    queryFn: ({ signal }) => fetchKeys(signal),
  });
  const idle = useQuery({
    ...options,
    enabled: active && !!directory.data,
    queryKey: ["model-idle"],
    refetchInterval: active ? 900000 : false,
    queryFn: overviewRead(async (signal) =>
      z
        .object({ models: z.array(z.string()).max(48) })
        .parse(await request("/api/usage/model-idle", { signal })),
    ),
  });
  if (!directory.data || directory.isError) return null;
  const now = Math.floor(
    Math.max(directory.dataUpdatedAt, keys.dataUpdatedAt) / 1000,
  );
  const rows = directory.data.active
    .map((m) => {
      const pool = routeStatus(scopeOf(m), accounts, m.id, now);
      const issues = [];
      if (!pool.count) issues.push("没有可选账号（" + pool.reason + "）");

      if (keys.isSuccess && !keys.data.some((k) => !keyBlock(k, m, now)))
        issues.push("没有匹配模型和档位的有效 Key");
      if (idle.isSuccess && idle.data.models.includes(m.id))
        issues.push("已有 30 天无生成准入记录");
      if (pool.count === 1 && (accounts.length > 1 || issues.length > 0))
        issues.unshift("仅一个可选账号");
      return { model: m.id, issues, critical: !pool.count };
    })
    .filter((r) => r.issues.length);
  const degraded =
    directory.data.historyCount === null || directory.data.observationsDegraded;
  if (!rows.length && !degraded) return null;
  return (
    <Alert
      title="模型提醒"
      color={degraded || rows.some((r) => r.critical) ? "orange" : "blue"}
    >
      {degraded && (
        <Anchor component={Link} to="/models">
          模型历史或发现存储异常，请查看模型目录。
        </Anchor>
      )}
      {rows.map((r) => (
        <Text key={r.model} size="sm" style={{ overflowWrap: "anywhere" }}>
          <Anchor
            component={Link}
            to="/models"
            state={{ diagnose: { model: r.model } }}
          >
            {r.model}
          </Anchor>{" "}
          · {r.issues.join(" · ")}
        </Text>
      ))}
    </Alert>
  );
}
