import styles from "./ModelDirectory.module.css";
import { type ReactNode, useState } from "react";
import {
  Group,
  Title,
  Paper,
  Alert,
  Button,
  Checkbox,
  Select,
  Stack,
  Text,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { request, ManagementError } from "../../shared/management";
import { accountName } from "../../shared/account-presentation";
import { localTime } from "../../shared/presentation";
import type { Account } from "../account-management/api";
import { fetchKeys } from "../key-management/api";
import {
  discovery,
  keyBlock,
  routeStatus,
  scopeOf,
} from "./AvailabilityMatrix";
import { parse, fetchHistory, type Directory, type Model } from "./api";

function profileChanges(model: Model) {
  const next = model.profileUpdate!;
  const window = (n?: number | null) => n?.toLocaleString() ?? "未知";
  const differences = [
    [
      "视觉输入",
      model.visionInput ? "支持" : "未启用",
      next.visionInput ? "支持" : "未启用",
    ],
    [
      "图片工具",
      model.imageGeneration ? "支持" : "未启用",
      next.imageGeneration ? "支持" : "未启用",
    ],
    ["上下文", window(model.contextWindow), window(next.contextWindow)],
    ["最大窗口", window(model.maxContextWindow), window(next.maxContextWindow)],
    [
      "推理档位",
      model.reasoningEfforts.join(" / ") || "无",
      next.reasoningEfforts.join(" / ") || "无",
    ],
    [
      "默认推理",
      model.defaultReasoningEffort ?? "自动",
      next.defaultReasoningEffort ?? "自动",
    ],
  ]
    .filter(([, from, to]) => from !== to)
    .map(([name, from, to]) => name + " " + from + " → " + to);
  if (next.resetReasoningRequired) differences.push("需重置档位");
  return differences.join(" · ") || "上游资料有变化，请单独审核细节";
}

export function ModelMaintenance({
  chosen,
  panel,
  discovery: renderDiscovery,
  review,
  refreshControls,
  directory: d,
  accounts,
  csrf,
  now,
  busy,
  onSaving,
  onSaved,
  onFailure,
}: {
  chosen: string | null;
  panel: "updates" | "replace" | "history";
  discovery: (background: ReactNode) => ReactNode;
  review: (model: Model) => void;
  refreshControls: ReactNode;
  directory: Directory;
  accounts: Account[];
  csrf: string;
  now: number;
  busy: boolean;
  onSaving: (active: boolean) => void;
  onSaved: (message: string) => void;
  onFailure: (message: string) => void;
}) {
  const client = useQueryClient();
  const routes = panel === "replace";

  const [source, setSource] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [version, setVersion] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);

  const history = useQuery({
    queryKey: ["model-history", d.revision],
    queryFn: ({ signal }) => fetchHistory(d.revision, signal),
    enabled: panel === "history" && !!d.historyCount,
    gcTime: 0,
    retry: false,
  });
  const keys = useQuery({
    queryKey: ["catalog-compatibility-keys"],
    queryFn: ({ signal }) => fetchKeys(signal),
    enabled: panel === "replace",
    gcTime: 0,
    retry: false,
  });
  const all = [...d.active, ...d.retired];
  const target = accounts.find((a) => a.id === d.account);
  const fresh =
    !!target &&
    target.id === chosen &&
    !!d.candidateRevision &&
    d.fetchedAt != null &&
    now >= d.fetchedAt &&
    now - d.fetchedAt < 900 &&
    target.mode === "enabled" &&
    target.authorization === "ready" &&
    (d.candidateAccountRevision ?? d.observations?.[target.id]?.revision) ===
      target.revision;
  const listed = (m: Model) =>
    d.candidateModels?.includes(m.id) ??
    (target && discovery(d, target, m.id, now)?.[0] === "已发现");
  const latest = target && d.observations?.[target.id];
  const superseded = (m: Model) =>
    latest &&
    d.fetchedAt != null &&
    latest.observedAt >= d.fetchedAt &&
    (latest.revision !== target?.revision || !latest.models.includes(m.id));
  const old = accounts.filter(
    (a) => a.id !== target?.id && all.some((m) => scopeOf(m).includes(a.id)),
  );
  const changes =
    panel === "replace"
      ? all.filter((m) => source && scopeOf(m).includes(source))
      : d.active.filter((m) => m.profileUpdate);
  const allowed = (m: Model) =>
    fresh &&
    (panel === "replace"
      ? !!listed(m) &&
        !superseded(m) &&
        !!target &&
        routeStatus([target.id], accounts, m.id, now).count === 1
      : !m.profileUpdate?.resetReasoningRequired);
  const affected = changes
    .filter((m) => selected.includes(m.id))
    .map((m) => {
      const groups = new Map<string, string[]>();
      for (const k of keys.data ?? []) {
        const reason = keyBlock(k, m, now) ?? "当前匹配";
        if (reason === "范围外") continue;
        const names = groups.get(reason) ?? [];
        names.push(k.displayName || k.id);
        groups.set(reason, names);
      }
      return { id: m.id, groups: [...groups] };
    });
  const saved = history.data?.find((h) => String(h.revision) === version);
  const before = all.find((m) => m.id === model);
  const after = saved?.models.find((m) => m.id === model);
  const removesLast =
    before?.state === "enabled" &&
    after?.state === "retired" &&
    d.active.length === 1;
  const names = (ids: string[]) =>
    ids.map((id) => accountName(id, accounts)).join("、") ||
    "自动（含以后新增账号）";
  const fields = (m: Model) => [
    ["状态", m.state === "enabled" ? "启用" : "停用"],
    ["路由范围", names(scopeOf(m))],
    ["视觉输入", m.visionInput ? "支持" : "未启用"],
    ["图片工具", m.imageGeneration ? "支持" : "未启用"],
    [
      "上下文 / 最大窗口",
      [m.contextWindow, m.maxContextWindow]
        .map((v) => v?.toLocaleString() ?? "未知")
        .join(" / "),
    ],
    [
      "推理档位",
      m.configuredReasoningEfforts
        ? "限定 · " + m.configuredReasoningEfforts.join(" / ")
        : m.reasoningEfforts.length
          ? "跟随模型 · " + m.reasoningEfforts.join(" / ")
          : "无",
    ],
    [
      "默认推理",
      m.configuredDefaultReasoningEffort
        ? "固定 · " + m.configuredDefaultReasoningEffort
        : m.defaultReasoningEffort
          ? "自动 · " + m.defaultReasoningEffort
          : "自动",
    ],
    [
      "输入 / 输出费率",
      [m.inputMicrosPerMillion, m.outputMicrosPerMillion]
        .map((v) => (v == null ? "未知" : v / 1e6))
        .join(" / "),
    ],
  ];
  const missing =
    panel === "updates" && fresh
      ? all.filter((m) => !listed(m)).map((m) => m.id)
      : [];
  const batchUpdates =
    panel === "updates" && changes.filter(allowed).length > 1;
  const restoredFields = after && fields(after);
  async function save(path: string, fields: object) {
    if (busy) return;
    onSaving(true);
    onFailure("");
    try {
      await client.cancelQueries({
        queryKey: ["model-directory"],
        exact: true,
      });
      const next = parse(
        await request("/api/models/" + path, {
          method: "PUT",
          csrf,
          body: { revision: d.revision, ...fields },
        }),
      );
      await client.cancelQueries({
        queryKey: ["model-directory"],
        exact: true,
      });
      client.setQueryData(["model-directory"], next);
      onSaved(
        path === "restore"
          ? "已恢复 " + model + " 的配置。"
          : path === "discovery"
            ? "后台发现设置已保存。"
            : "已更新 " + selected.length + " 个模型。",
      );
    } catch (e) {
      onFailure(
        e instanceof ManagementError && e.status === 409
          ? "配置、账号或候选已变化，请刷新后重新审核。"
          : "无法确认保存结果，请核对最新目录。",
      );
      await client.invalidateQueries({ queryKey: ["model-directory"] });
    } finally {
      onSaving(false);
    }
  }

  return (
    <Stack gap="md" style={{ overflowWrap: "anywhere" }}>
      {panel === "updates" &&
        renderDiscovery(
          <Group
            justify="space-between"
            mt="md"
            pt="sm"
            gap="xs"
            className={styles.background}
          >
            <Stack gap={2} style={{ flex: "1 1 12rem" }}>
              <Text size="sm" fw={500}>
                后台发现 · {d.autoDiscovery ? "已开启" : "已关闭"}
              </Text>
              <Text size="xs" c="dimmed">
                定期读取已启用账号的列表，不发送生成请求。
              </Text>
            </Stack>
            <Button
              size="compact-sm"
              variant="subtle"
              disabled={busy}
              onClick={() =>
                void save("discovery", { enabled: !d.autoDiscovery })
              }
            >
              {d.autoDiscovery ? "关闭" : "开启"}后台发现
            </Button>
          </Group>,
        )}
      {panel === "updates" &&
        d.account === chosen &&
        d.fetchedAt != null &&
        !fresh && (
          <Text size="sm" c="dimmed">
            上次获取的资料已失效，请刷新候选后再审核更新。
          </Text>
        )}
      {(routes || (panel === "updates" && fresh && target)) && (
        <Paper withBorder p="md">
          <Stack gap="sm">
            {routes ? (
              <>
                <Text fw={600} size="sm">
                  选择新账号并刷新，再核对替换范围
                </Text>
                {refreshControls}
              </>
            ) : (
              <Title order={2} size="h4">
                已有模型资料 · {changes.length} 项变更
              </Title>
            )}
            {!fresh || !target ? (
              <Text size="sm" c="dimmed">
                请先刷新候选，获取有效的模型列表。
              </Text>
            ) : (
              <>
                {routes && (
                  <Text size="sm">
                    替换为 · {accountName(target.id, accounts)} ·{" "}
                    {localTime(d.fetchedAt!)}
                  </Text>
                )}
                {routes ? (
                  <>
                    <Select
                      label="待替换账号"
                      value={source}
                      data={old.map((a) => ({
                        label: accountName(a.id, accounts),
                        value: a.id,
                      }))}
                      onChange={(v) => {
                        setSource(v);
                        setSelected([]);
                      }}
                    />
                    <Text size="sm">
                      仅替换指定范围内的旧账号。自动范围、旧会话、Key
                      权限、全局优先级和额度任务设置保持原样。未列出、冷却或不可用的目标无法勾选。
                    </Text>
                  </>
                ) : (
                  <>
                    {batchUpdates && (
                      <Text size="sm" c="dimmed">
                        批量更新保留费率、路由和兼容的推理设置。需要重置档位的模型请单独审核。
                      </Text>
                    )}
                  </>
                )}
                {routes && changes.length === 0 && (
                  <Text size="sm">暂无待处理项。</Text>
                )}
                {(routes || changes.length > 0) && (
                  <>
                    <Checkbox.Group value={selected} onChange={setSelected}>
                      <Stack>
                        {changes.map((m) => (
                          <Group
                            key={m.id}
                            gap="sm"
                            justify="space-between"
                            wrap="nowrap"
                          >
                            {!routes && (!batchUpdates || !allowed(m)) ? (
                              <Stack gap={3} style={{ minWidth: 0 }}>
                                <Text size="sm" fw={600}>
                                  {m.id}
                                </Text>
                                <Text size="xs" c="dimmed">
                                  {profileChanges(m)}
                                </Text>
                              </Stack>
                            ) : (
                              <Checkbox
                                style={{ minWidth: 0 }}
                                value={m.id}
                                disabled={!allowed(m)}
                                label={
                                  m.id +
                                  (m.state === "retired" ? "（停用）" : "")
                                }
                                description={
                                  routes
                                    ? names(scopeOf(m)) +
                                      " → " +
                                      (superseded(m)
                                        ? "最新列表未确认，请重新刷新候选"
                                        : listed(m)
                                          ? names([
                                              ...new Set(
                                                scopeOf(m).map((id) =>
                                                  id === source
                                                    ? target.id
                                                    : id,
                                                ),
                                              ),
                                            ])
                                          : "未列出")
                                    : profileChanges(m)
                                }
                              />
                            )}
                            {!routes && (
                              <Button
                                variant="subtle"
                                size="compact-sm"
                                disabled={busy}
                                style={{ flexShrink: 0, minHeight: 36 }}
                                onClick={() => review(m)}
                              >
                                {batchUpdates ? "单独审核" : "审核更新"}
                              </Button>
                            )}
                          </Group>
                        ))}
                      </Stack>
                    </Checkbox.Group>
                    {routes && (
                      <Stack gap={4}>
                        <Text size="sm">
                          权限范围涉及的 Key · 按启用状态、有效期和档位统计
                        </Text>
                        {keys.isError ? (
                          <Text c="red">读取失败</Text>
                        ) : !keys.data ? (
                          <Text>读取中</Text>
                        ) : (
                          affected.map(({ id, groups }) => (
                            <Stack gap={2} key={id}>
                              <Text size="sm" fw={600}>
                                {id}
                              </Text>
                              {!groups.length && (
                                <Text size="sm">没有授权此模型的 Key</Text>
                              )}
                              {groups.map(([label, names]) => (
                                <Text
                                  key={label}
                                  size="sm"
                                  style={{ overflowWrap: "anywhere" }}
                                >
                                  {label}（{names.length}）· {names.join("、")}
                                </Text>
                              ))}
                            </Stack>
                          ))
                        )}
                      </Stack>
                    )}
                    {(routes || selected.length > 0) && (
                      <Button
                        disabled={
                          busy ||
                          !selected.length ||
                          selected.some(
                            (id) =>
                              !changes.some((m) => m.id === id && allowed(m)),
                          ) ||
                          (routes && (!keys.isSuccess || keys.isFetching))
                        }
                        onClick={() =>
                          void save("batch", {
                            candidateRevision: d.candidateRevision,
                            models: selected,
                            ...(routes ? { replaceAccount: source } : {}),
                          })
                        }
                      >
                        确认{routes ? "替换账号" : "更新资料"}（
                        {selected.length}）
                      </Button>
                    )}
                  </>
                )}
                {!routes && missing.length > 0 && (
                  <Text size="sm" c="dimmed">
                    本次未列出 {missing.join("、")}
                    。这不代表账号一定不支持这些模型。
                  </Text>
                )}
              </>
            )}
          </Stack>
        </Paper>
      )}
      {panel === "history" && (
        <Stack>
          <Text size="sm" c="dimmed">
            {d.historyCount == null
              ? "配置历史不可用。"
              : d.historyCount
                ? "选择快照和模型，对比后可单独恢复该模型。"
                : "暂无历史快照。保存模型配置后可在这里查看和恢复。"}
          </Text>
          {history.isError && (
            <Alert color="orange">
              历史读取失败或目录已变化。
              <Button
                variant="subtle"
                onClick={() =>
                  void client
                    .invalidateQueries({ queryKey: ["model-directory"] })
                    .then(() => history.refetch())
                }
              >
                重试
              </Button>
            </Alert>
          )}
          {!!d.historyCount && (
            <Select
              disabled={!history.isSuccess || busy}
              label="变更前版本"
              data={(history.data ?? []).map((h) => ({
                value: String(h.revision),
                label: "版本 " + h.revision + " · " + localTime(h.saved),
              }))}
              value={version}
              onChange={(v) => {
                setVersion(v);
                setModel(null);
              }}
            />
          )}
          {saved && (
            <Select
              disabled={busy}
              label="要恢复的模型"
              value={model}
              data={saved.models.map((m) => m.id)}
              onChange={setModel}
            />
          )}
          {before && after && restoredFields && (
            <>
              <table className={styles.comparison}>
                <thead>
                  <tr>
                    <th>配置项</th>
                    <th>当前</th>
                    <th>恢复后</th>
                  </tr>
                </thead>
                <tbody>
                  {fields(before).map(([label, value], index) => {
                    const next = restoredFields[index][1];
                    return (
                      <tr key={label}>
                        <th scope="row">{label}</th>
                        <td>{value}</td>
                        <td>
                          {value !== next ? <strong>{next}</strong> : next}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <Text size="xs" c="dimmed">
                费率单位为美元／百万 Token。
              </Text>
              {!before.configuredReasoningEfforts &&
                after.configuredReasoningEfforts && (
                  <Alert color="yellow">
                    恢复后，普通请求必须显式指定推理档位，省略档位的请求会被拒绝。
                  </Alert>
                )}
              <Alert color="orange">
                恢复该模型的完整资料、费率、启停状态、推理设置与账号范围。历史账单与其他模型保持原样。当前可选账号{" "}
                {routeStatus(scopeOf(after), accounts, after.id, now).count}{" "}
                个。
              </Alert>
              {removesLast && (
                <Alert color="orange">
                  至少保留一个启用的对话模型，请先启用其他模型。
                </Alert>
              )}
              <Button
                disabled={busy || removesLast || !history.isSuccess}
                onClick={() =>
                  void save("restore", {
                    model,
                    sourceRevision: saved?.revision,
                  })
                }
              >
                确认恢复此模型
              </Button>
            </>
          )}
        </Stack>
      )}
    </Stack>
  );
}
