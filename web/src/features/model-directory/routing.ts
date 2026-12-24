import { useQuery } from "@tanstack/react-query";
import { defaults, fetchPerformance } from "../usage/api";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { scopeOf } from "./AvailabilityMatrix";
import type { Directory, Model } from "./api";

export function includesAccount(model: Model, id: string) {
  const ids = scopeOf(model);
  return !ids.length || ids.includes(id);
}

export function useRouteTraffic(enabled: boolean) {
  const masked = usePrivacyMask();
  const end = Math.floor(Date.now() / 3600000) * 3600 + 3600;
  const query = useQuery({
    queryKey: ["route-traffic", end],
    queryFn: ({ signal }) =>
      fetchPerformance(
        { ...defaults(), window: { start: end - 168 * 3600, end } },
        signal,
      ),
    enabled: enabled && !masked,
    retry: false,
    staleTime: 60000,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const data = !enabled || masked || query.isError ? undefined : query.data;
  if (
    !data ||
    data.models.count !== data.models.rows.length ||
    data.accounts.count !== data.accounts.rows.length
  )
    return {
      message: masked
        ? "隐私模式下隐藏流量"
        : query.isFetching
          ? "正在读取流量"
          : data
            ? "样本不完整，无法计算覆盖率"
            : "流量数据不可用",
    };
  return {
    data,
    message: data.truncated
      ? "近七天数据已截断，仅统计最近 " + data.overall.requests + " 次样本"
      : data.overall.requests
        ? ""
        : "近七天暂无请求",
  };
}
export type Traffic = ReturnType<typeof useRouteTraffic>;
export function coverage(directory: Directory, id: string, traffic: Traffic) {
  const models = directory.active.filter((m) => includesAccount(m, id));
  const excluded = directory.active.filter((m) => !includesAccount(m, id));
  const data = traffic.data;
  const counts = new Map(data?.models.rows.map((r) => [r.name, r.requests]));
  const sum = (list: Model[]) =>
    list.reduce((n, m) => n + (counts.get(m.id) ?? 0), 0);
  const total = sum(directory.active);
  const missed = excluded.filter((m) => counts.get(m.id));
  return {
    models,
    excluded,
    missed,
    counts,
    total,
    covered: sum(models),
    requests: data
      ? (data.accounts.rows.find((r) => r.name === id)?.requests ?? 0)
      : undefined,
  };
}
