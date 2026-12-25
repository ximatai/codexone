import { type ReactNode, useState } from "react";
import {
  Group,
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

function profile(m: Model) {
  return [
    m.visionInput ? "视觉" : "文本",
    "上下文 " + (m.contextWindow ?? "未知"),
    "最大 " + (m.maxContextWindow ?? "未知"),
    "档位 " +
      m.reasoningEfforts.join("/") +
      " · 默认 " +
      (m.defaultReasoningEffort ?? "自动"),
  ].join(" · ");
}

export function ModelMaintenance({
  chosen,
  panel,
  setPanel,
  routes,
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
  panel: string | null;
  setPanel: (panel: string | null) => void;
  routes: boolean;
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
  const describe = (m: Model) =>
    [
      m.state === "enabled" ? "启用" : "停用",
      names(scopeOf(m)),
      profile(m),
      "输入 / 输出美元每百万 Token " +
        [m.inputMicrosPerMillion, m.outputMicrosPerMillion]
          .map((v) => (v == null ? "未知" : v / 1e6))
          .join(" / "),
    ].join(" · ");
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
  function tool(name: string, label: string) {
    return (
      <Button
        variant={panel === name ? "light" : "subtle"}
        color={panel === name ? "blue" : "gray"}
        size="sm"
        disabled={busy}
        aria-expanded={panel === name}
        onClick={() => {
          setPanel(panel === name ? null : name);
          setSelected([]);
        }}
      >
        {label}
      </Button>
    );
  }
  const kind = routes ? "replace" : "updates";
  const count = d.active.filter((m) => m.profileUpdate).length;
  return (
    <Stack gap="xs">
      {!routes && (
        <Group gap={4}>
          {tool(
            "discovery",
            "后台发现 · " + (d.autoDiscovery ? "已开启" : "已关闭"),
          )}
          {tool(
            "updates",
            count ? "模型更新 · " + count + " 项变更" : "模型更新",
          )}
          {tool(
            "history",
            "配置历史" + (d.historyCount == null ? " · 不可用" : ""),
          )}
        </Group>
      )}
      {panel && (
        <Paper withBorder p="md" style={{ overflowWrap: "anywhere" }}>
          {panel === "discovery" && (
            <Stack>
              <Text size="sm">
                定期读取已启用账号的模型列表，包含新接入和重新授权的账号。只保存短期列表，不发送生成请求。更新模型资料仍需手动刷新并确认。
              </Text>
              <Button
                variant="default"
                disabled={busy}
                onClick={() =>
                  void save("discovery", { enabled: !d.autoDiscovery })
                }
              >
                {d.autoDiscovery ? "关闭" : "开启"}后台发现
              </Button>
            </Stack>
          )}
          {panel === kind && (
            <Stack gap="sm">
              <Text fw={600} size="sm">
                {routes
                  ? "选择新账号并刷新，再核对替换范围"
                  : "选择资料来源账号并刷新"}
              </Text>
              {refreshControls}
              {!fresh || !target ? (
                <Text size="sm" c="dimmed">
                  请先刷新候选，获取有效的模型列表。
                </Text>
              ) : (
                <>
                  <Text size="sm">
                    {routes ? "替换为" : "资料来源"} ·{" "}
                    {accountName(target.id, accounts)} ·{" "}
                    {localTime(d.fetchedAt!)}
                  </Text>
                  {kind === "replace" ? (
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
                      <Text size="sm">
                        新候选 ·{" "}
                        {d.candidates.map((m) => m.id).join("、") || "无"}
                        。启用请逐项审核。
                      </Text>
                      <Text size="sm">
                        本次未列出 ·{" "}
                        {all
                          .filter((m) => !listed(m))
                          .map((m) => m.id)
                          .join("、") || "无"}
                        。未列出不能证明不支持。
                      </Text>
                      <Text size="sm">
                        下列已启用模型有资料变更。确认后更新完整上游资料，保留费率、路由和兼容的档位设置。需重置档位的请单独处理。
                      </Text>
                    </>
                  )}
                  {changes.length === 0 && (
                    <Text size="sm">暂无待处理项。</Text>
                  )}
                  <Checkbox.Group value={selected} onChange={setSelected}>
                    <Stack>
                      {changes.map((m) => (
                        <Checkbox
                          key={m.id}
                          value={m.id}
                          disabled={!allowed(m)}
                          label={
                            m.id + (m.state === "retired" ? "（停用）" : "")
                          }
                          description={
                            kind === "replace"
                              ? names(scopeOf(m)) +
                                " → " +
                                (superseded(m)
                                  ? "最新列表未确认，请重新刷新候选"
                                  : listed(m)
                                    ? names([
                                        ...new Set(
                                          scopeOf(m).map((id) =>
                                            id === source ? target.id : id,
                                          ),
                                        ),
                                      ])
                                    : "未列出")
                              : profile(m) +
                                " → " +
                                profile(m.profileUpdate!) +
                                (m.profileUpdate?.resetReasoningRequired
                                  ? " · 需重置档位"
                                  : "")
                          }
                        />
                      ))}
                    </Stack>
                  </Checkbox.Group>
                  {kind === "replace" && (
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
                  <Button
                    disabled={
                      busy ||
                      !selected.length ||
                      selected.some(
                        (id) => !changes.some((m) => m.id === id && allowed(m)),
                      ) ||
                      (kind === "replace" &&
                        (!keys.isSuccess || keys.isFetching))
                    }
                    onClick={() =>
                      void save("batch", {
                        candidateRevision: d.candidateRevision,
                        models: selected,
                        ...(kind === "replace"
                          ? { replaceAccount: source }
                          : {}),
                      })
                    }
                  >
                    确认{kind === "replace" ? "替换账号" : "更新资料"}（
                    {selected.length}）
                  </Button>
                </>
              )}
            </Stack>
          )}
          {panel === "history" && (
            <Stack>
              <Text fw={600} size="sm">
                配置历史 ·{" "}
                {d.historyCount == null ? "不可用" : d.historyCount + " 个快照"}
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
              <Select
                disabled={!history.isSuccess}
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
              {saved && (
                <Select
                  label="要恢复的模型"
                  value={model}
                  data={saved.models.map((m) => m.id)}
                  onChange={setModel}
                />
              )}
              {before && after && (
                <>
                  <Text size="sm">当前 · {describe(before)}</Text>
                  <Text size="sm">恢复后 · {describe(after)}</Text>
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
        </Paper>
      )}
    </Stack>
  );
}
