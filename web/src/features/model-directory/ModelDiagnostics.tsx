import { resetPlanLabel } from "../account-management/quota";
import {
  Alert,
  Badge,
  Button,
  Group,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Text,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { accountName } from "../../shared/account-presentation";
import { ManagementError } from "../../shared/management";
import { localTime } from "../../shared/presentation";
import type { Account } from "../account-management/api";
import { faults, suggestion } from "../usage/diagnosis";
import { discovery } from "./AvailabilityMatrix";
import {
  fetchModelEvidence,
  previewRoute,
  type Directory,
  type MeasuredCatalog,
  type ModelEvidence,
  type Preview,
} from "./api";
import { quotaProgressLabel, routeReasons } from "./routeReasons";

type Props = {
  directory: Directory;
  accounts: Account[];
  report: MeasuredCatalog;
  initialModel?: string;
  autoRun?: boolean;
  keyId: string;
  csrf: string;
};

function resultLabel(reason: string) {
  return Object.hasOwn(routeReasons, reason)
    ? routeReasons[reason]
    : "原因未记录";
}
function Results({
  directory,
  accounts,
  model,
  preview,
  history,
  checkedAt,
}: Pick<Props, "directory" | "accounts"> & {
  model: string;
  preview: Preview;
  history?: ModelEvidence;
  checkedAt: number;
}) {
  const eligible = preview.candidates.filter(
    (row) => row.reason === "selected" || row.reason === "ready",
  );
  return (
    <Stack gap="xs">
      <Group justify="space-between" gap="xs">
        <Text size="sm" fw={600} role="status">
          {preview.candidates.length > 0 &&
            eligible.length +
              " / " +
              preview.candidates.length +
              " 个账号可选 · "}
          {resultLabel(preview.reason)}
        </Text>
        <Text c="dimmed" size="xs">
          检查于 {localTime(checkedAt)}
        </Text>
      </Group>
      {preview.autoResetInSeconds && (
        <Text size="sm">{resetPlanLabel(preview.autoResetInSeconds)}</Text>
      )}
      {preview.quotaProgress && (
        <Text size="sm">
          预计选中账号 · {quotaProgressLabel(preview.quotaProgress)}
        </Text>
      )}
      {!history && (
        <Text c="orange" size="sm">
          近期记录暂不可用。可以稍后重新模拟。
        </Text>
      )}
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xs">
        {preview.candidates.map((candidate) => {
          const id = candidate.id;
          const account = accounts.find((a) => a.id === id);
          const found =
            account && discovery(directory, account, model, checkedAt);
          const record = history?.accounts.find((a) => a.id === id);
          const perf = record?.performance;
          const failure = record?.failure;
          const success = record?.successAt;
          const selected = id === preview.selected;
          return (
            <Paper withBorder radius="md" p="sm" key={id}>
              <Stack gap={5}>
                <Group justify="space-between" gap={6}>
                  <Text size="sm" fw={600} style={{ overflowWrap: "anywhere" }}>
                    {accountName(id, accounts)}
                  </Text>
                  <Badge
                    variant="light"
                    color={
                      selected
                        ? "teal"
                        : candidate.reason === "ready"
                          ? "blue"
                          : "orange"
                    }
                  >
                    {resultLabel(candidate.reason)}
                  </Badge>
                </Group>
                <Text size="xs" c="dimmed">
                  {found?.[0] ?? "发现未核实"} · {candidate.active} 条在途
                  {candidate.until != null &&
                    " · 预计至 " + localTime(candidate.until)}
                </Text>
                {history && (
                  <>
                    <Text size="sm">
                      {success
                        ? "最近成功 " + localTime(success)
                        : "近 24 小时无已结算的成功记录"}
                    </Text>
                    {perf && perf.requests > 0 && (
                      <Text size="xs">
                        已结算 {perf.requests} 次 · 成功{" "}
                        {((100 * perf.succeeded) / perf.requests).toFixed(1)}% ·
                        限流 {perf.rateLimited} 次 · 首 Token P95{" "}
                        {perf.tokenP95 == null ? "—" : perf.tokenP95 + " ms"} ·
                        输出中位数{" "}
                        {perf.rateMedian == null
                          ? "—"
                          : perf.rateMedian.toFixed(1) + " Token/s"}
                      </Text>
                    )}
                    {failure && (
                      <Text size="xs" c="dimmed">
                        最近失败 {localTime(failure.at)} ·{" "}
                        {faults[failure.reason] ?? "其他失败"}
                        {failure.usagePending && " · 用量待核对"}
                      </Text>
                    )}
                    {failure &&
                      (success && success > failure.at ? (
                        <Text size="xs" c="teal">
                          失败后已有成功请求
                        </Text>
                      ) : (
                        <Text size="xs">{suggestion(failure.reason)}</Text>
                      ))}
                  </>
                )}
              </Stack>
            </Paper>
          );
        })}
      </SimpleGrid>
      <Text size="xs" c="dimmed">
        按新文本请求模拟，不占用额度，不含续接绑定。发现结果来自本页目录快照。近
        24 小时记录按同一 Key
        和模型的准入时间统计，包含所有档位。历史成功不保证下次可用。
      </Text>
    </Stack>
  );
}

export function ModelDiagnostics({
  directory,
  accounts,
  report,
  keyId,
  initialModel,
  autoRun,
  csrf,
}: Props) {
  const [choice, setChoice] = useState<string | null>(null);
  const [level, setLevel] = useState<string | null>(null);
  const model =
    choice ?? initialModel ?? report.models[0]?.id ?? directory.active[0].id;
  const visible = report.models.find((m) => m.id === model);
  const levels = visible?.reasoningEfforts ?? [];
  const recommended = visible?.defaultEffort;
  const effort =
    level && levels.includes(level)
      ? level
      : recommended && levels.includes(recommended)
        ? recommended
        : levels[0];
  const params = {
    revision: directory.revision,
    key: keyId,
    model,
    kind: "text",
    ...(effort ? { effort } : {}),
  };
  const query = useQuery({
    queryKey: ["model-diagnostics", params, report.keyRevision],
    queryFn: async ({ signal }) => {
      const [preview, history] = await Promise.all([
        previewRoute(params, csrf, signal),
        fetchModelEvidence(keyId, model, signal).catch((error: unknown) => {
          if (
            signal.aborted ||
            (error instanceof ManagementError && error.status === 401)
          )
            throw error;
          return undefined;
        }),
      ]);
      return {
        preview,
        history,
        checkedAt: history?.asOf ?? Math.floor(Date.now() / 1000),
      };
    },
    enabled: !!autoRun && !!visible && !choice && !level,
    gcTime: 0,
    retry: false,
  });
  return (
    <Paper withBorder radius="md" p="sm">
      <Stack gap="sm">
        <Group justify="space-between" gap="xs">
          <Text size="sm" fw={600}>
            调用诊断
          </Text>
          <Badge color={visible ? "teal" : "orange"} variant="light">
            目录已启用 · {visible ? "Key 可见" : "Key 不可见"}
          </Badge>
        </Group>
        <Group align="end" gap="xs">
          <Select
            label="检查模型"
            size="xs"
            searchable
            value={model}
            allowDeselect={false}
            data={directory.active.map((m) => m.id)}
            onChange={(value) => {
              setChoice(value);
              setLevel(null);
            }}
          />
          {levels.length > 0 && (
            <Select
              label="检查档位"
              size="xs"
              w={120}
              value={effort}
              allowDeselect={false}
              data={levels}
              onChange={setLevel}
            />
          )}
          <Button
            size="xs"
            variant="light"
            disabled={!visible}
            loading={query.isFetching}
            onClick={() => void query.refetch()}
          >
            模拟新请求
          </Button>
        </Group>
        {!visible ? (
          <Text size="sm" c="orange">
            请检查此 Key 的模型范围与允许的推理档位，当前没有可用交集。
          </Text>
        ) : query.isFetching ? (
          <Text size="sm">正在核对路由与近期记录…</Text>
        ) : query.isError ? (
          <Alert color="orange">
            {query.error instanceof ManagementError &&
            query.error.status === 409
              ? "模型目录已更改，请刷新页面。"
              : "无法模拟路由，请稍后重试。"}
          </Alert>
        ) : query.data ? (
          <Results
            {...query.data}
            directory={directory}
            accounts={accounts}
            model={model}
          />
        ) : (
          <Text c="dimmed" size="xs">
            检查新文本请求的候选账号和近 24
            小时的调用结果。只读本地记录，不请求上游。
          </Text>
        )}
      </Stack>
    </Paper>
  );
}
