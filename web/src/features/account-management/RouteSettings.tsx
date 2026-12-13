import styles from "./accounts.module.css";
import { useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Group,
  MultiSelect,
  Select,
  Stack,
  Table,
  Text,
} from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { notifications } from "@mantine/notifications";
import { accountName } from "../../shared/account-presentation";
import { useManagementSession } from "../../shared/session";
import { ManagementError, request } from "../../shared/management";
import { PrivateName, usePrivacyMask } from "../../shared/privacy-mask";
import { localTime } from "../../shared/presentation";
import { fetchKeys } from "../key-management/api";
import {
  parse,
  previewRoute,
  type Strategy,
  type Directory,
} from "../model-directory/api";
import type { Account } from "./api";

const names: Record<Strategy, string> = {
  inherit: "继承服务配置",
  balanced: "均衡分配",
  soonest_reset: "最早重置优先",
  priority: "主备模式",
};
const descriptions: Record<Strategy, string> = {
  inherit: "使用服务启动时的配置。升级后未设置策略的网关默认沿用该配置。",
  balanced: "优先使用在途请求最少的账号，负载相同则按请求标识分配。",
  soonest_reset:
    "负载相同的纯文本对话优先使用有余额且重置更早的账号。有任何候选缺少可信额度时整组退回均衡分配。",
  priority:
    "从上到下选取第一个合格账号，均不可用时在其余账号间均衡分配。主账号恢复后，新请求会重新优先使用它。",
};
const reasons: Record<string, string> = {
  disabled: "已停用",
  draining: "仅续接已有会话",
  authorization: "授权未就绪或需重新授权",
  catalog: "模型绑定至其他账号或档位限制",
  rate_limited: "限流冷却中",
  pacing: "上游退避中",
  capacity: "账号并发已满",
  selected: "预计选中",
  ready: "可用，本次排序靠后",
  priority: "命中主备顺序",
  only_ready: "仅此账号可用",
  balanced: "同等负载下均衡分配",
  least_active: "在途最少",
  available_quota: "优先使用仍有额度的账号",
  soonest_reset: "额度最早重置",
  quota_fallback: "额度证据不足，已按负载均衡",
  unavailable: "当前暂无就绪账号",
  key_denied: "Key 不可用，或不允许此模型、能力或档位",
  key_limit: "Key 已达到并发或 Token 限制",
  key_expired: "Key 已过期",
  maintenance: "暂停准入",
  storage_pressure: "存储空间不足",
  effort_unavailable: "模型未启用此推理档位",
  effort_required: "此模型要求明确传入推理档位",
  vision_unavailable: "目录未启用视觉输入",
};
type Props = { accounts: Account[]; directory: Directory };
export function RouteSettings({
  accounts,
  directory,
  setSaving,
  close,
}: Props & { setSaving: (v: boolean) => void; close: () => void }) {
  const routing = directory.routing!;
  const [strategy, setStrategy] = useState<Strategy>(routing.strategy);
  const [priority, setPriority] = useState(routing.priority);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const masked = usePrivacyMask();
  const session = useManagementSession();
  const client = useQueryClient();
  const order = strategy === "priority" ? priority : [];
  const list = [...new Set([...accounts.map((a) => a.id), ...priority])].map(
    (id, i) => ({
      value: id,
      label: masked
        ? "账号 " + (i + 1)
        : accountName(id, accounts) +
          (accounts.some((a) => a.id === id) ? "" : " · 已移除"),
    }),
  );
  const valid =
    strategy !== "priority" ||
    (order.length > 0 &&
      order.every((id) => accounts.some((a) => a.id === id)));
  const changed =
    strategy !== routing.strategy ||
    order.join(",") !== routing.priority.join(",");
  function move(i: number, j: number) {
    const next = [...priority];
    [next[i], next[j]] = [next[j], next[i]];
    setPriority(next);
  }
  async function save() {
    if (!session.session || working || !valid || !changed) return;
    setError("");
    setSaving(true);
    setWorking(true);
    try {
      const data = parse(
        await request("/api/models/routing", {
          method: "PUT",
          csrf: session.session.csrf,
          body: { revision: directory.revision, strategy, priority: order },
        }),
      );
      client.setQueryData(["model-directory"], data);
      void client.invalidateQueries({ queryKey: ["key-options"] });
      notifications.show({
        message:
          "调度策略已保存，新请求将按" +
          names[data.routing!.effective] +
          "选择账号。",
        color: "teal",
      });
      close();
    } catch (e) {
      if (e instanceof ManagementError && e.status === 409)
        setError("目录已更新，请重新读取后再调整。");
      else setError("未能确认保存结果，请重新读取当前策略。");
    } finally {
      setWorking(false);
      setSaving(false);
    }
  }
  return (
    <Stack>
      <Text size="sm">
        当前生效 · {names[routing.effective]}　目录修订 {directory.revision}
      </Text>
      <Select
        label="账号选择方式"
        disabled={working}
        value={strategy}
        allowDeselect={false}
        data={Object.entries(names).map(([value, label]) => ({
          value,
          label:
            value === "inherit"
              ? label + "（" + names[routing.inherited] + "）"
              : label,
        }))}
        onChange={(v) => v && setStrategy(v as Strategy)}
      />
      <Text size="sm" c="dimmed">
        {descriptions[strategy]}
      </Text>
      {strategy === "priority" && (
        <>
          <MultiSelect
            label="优先账号"
            placeholder="选择一个或多个账号"
            value={priority}
            onChange={setPriority}
            data={list}
            searchable
            disabled={working}
          />
          {priority.map((id, i) => (
            <Group justify="space-between" key={id}>
              <Text size="sm">
                {i + 1}. <PrivateName>{accountName(id, accounts)}</PrivateName>
              </Text>
              <Group gap={6}>
                <Button
                  size="compact-xs"
                  variant="light"
                  disabled={working || !i}
                  onClick={() => move(i, i - 1)}
                >
                  上移
                </Button>
                <Button
                  size="compact-xs"
                  variant="light"
                  disabled={working || i === priority.length - 1}
                  onClick={() => move(i, i + 1)}
                >
                  下移
                </Button>
              </Group>
            </Group>
          ))}
        </>
      )}
      <Text size="sm" c="dimmed">
        策略仅影响后续请求。已有连接、强制绑定和会话亲和优先，仍会检查模型、授权、容量及冷却。
      </Text>
      {directory.revision === 0 && (
        <Alert color="yellow">
          首次保存也会把当前模型目录写入数据库。此后模型配置由管理台维护。
        </Alert>
      )}
      {error && (
        <Alert color="red">
          {error}
          <Button
            variant="subtle"
            onClick={() =>
              void client.invalidateQueries({ queryKey: ["model-directory"] })
            }
          >
            重新读取
          </Button>
        </Alert>
      )}
      <Group justify="flex-end">
        <Button variant="default" disabled={working} onClick={close}>
          取消
        </Button>
        <Button
          disabled={!changed || !valid || !!error}
          loading={working}
          onClick={() => void save()}
        >
          保存策略
        </Button>
      </Group>
    </Stack>
  );
}

export function RouteSimulation({ directory, accounts }: Props) {
  const session = useManagementSession();
  const masked = usePrivacyMask();
  const keys = useQuery({
    queryKey: ["pool-simulation-keys"],
    queryFn: ({ signal }) => fetchKeys(signal),
    gcTime: 0,
    retry: false,
  });
  const [key, setKey] = useState<string | null>(null);
  const [kind, setKind] = useState("text");
  const [model, setModel] = useState<string | null>(
    directory.active[0]?.id ?? null,
  );
  const [selection, setEffort] = useState<string | null>();
  const [run, setRun] = useState(0);
  const image = kind === "images";
  const list = image
    ? directory.imageModels
    : directory.active.map((m) => m.id);
  const spec = image
    ? undefined
    : directory.active.find((entry) => entry.id === model);
  const selectedKey = keys.data?.find((item) => item.id === key);
  const range = spec && selectedKey?.reasoningEfforts?.[spec.id];
  const allowed =
    spec?.reasoningEfforts.filter((v) => !range || range.includes(v)) ?? [];
  const restricted = !!(spec?.configuredReasoningEfforts || range);
  const preferred = spec?.defaultReasoningEffort;
  const suggested =
    preferred && allowed.includes(preferred) ? preferred : allowed[0];
  const effort =
    selection === undefined && restricted
      ? suggested
      : selection && allowed.includes(selection)
        ? selection
        : null;
  const params = {
    revision: directory.revision,
    model: model ?? "",
    key: key ?? "",
    kind,
    ...(effort ? { effort } : {}),
  };
  const query = useQuery({
    queryKey: ["route-preview", params, run],
    queryFn: ({ signal }) =>
      previewRoute(params, session.session!.csrf, signal),
    enabled: !!run && !!key && !!model && !!session.session,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const result = query.data;
  return (
    <Stack>
      <Text size="sm">
        当前策略 · {names[directory.routing!.effective]}
        。模拟全新请求，只读本地数据，不发起上游请求或占用额度。未解密或刷新凭证，未模拟会话亲和。并发变化和均衡时的请求标识会影响实际选择。
      </Text>
      <div className={styles.previewGrid}>
        <Select
          label="模拟 Key"
          searchable
          value={key}
          placeholder={keys.isPending ? "读取中" : "请选择 Key"}
          data={
            keys.data?.map((k, i) => ({
              value: k.id,
              label:
                (masked ? "Key " + (i + 1) : k.displayName || k.principal) +
                (k.enabled ? "" : " · 已停用"),
            })) ?? []
          }
          onChange={(v) => {
            setKey(v);
            setEffort(undefined);
            setRun(0);
          }}
        />
        <Select
          label="请求类型"
          value={kind}
          allowDeselect={false}
          onChange={(v) => {
            if (!v) return;
            setKind(v);
            setModel(
              (v === "images"
                ? directory.imageModels[0]
                : directory.active[0]?.id) ?? null,
            );
            setEffort(undefined);
            setRun(0);
          }}
          data={[
            { value: "text", label: "文本对话" },
            { value: "vision", label: "带图对话" },
            {
              value: "images",
              label: "原生图片",
              disabled: !directory.imageModels.length,
            },
          ]}
        />
        <Select
          label="模拟模型"
          value={model}
          allowDeselect={false}
          searchable
          data={list}
          onChange={(v) => {
            setModel(v);
            setEffort(undefined);
            setRun(0);
          }}
        />
        {!image && (
          <Select
            label="推理档位"
            value={effort}
            placeholder="未指定"
            clearable
            data={allowed}
            description={
              restricted
                ? allowed.length
                  ? "仅列出共同允许的档位，清空可模拟未传档位。"
                  : "模型与 Key 没有共同允许的推理档位。"
                : undefined
            }
            clearButtonProps={{ "aria-label": "清空模拟档位" }}
            onChange={(v) => {
              setEffort(v);
              setRun(0);
            }}
          />
        )}
      </div>
      {keys.isError && (
        <Alert color="red">
          无法读取访问密钥。
          <Button variant="subtle" onClick={() => void keys.refetch()}>
            重试
          </Button>
        </Alert>
      )}
      <Group>
        <Button
          disabled={!session.session || !key || !model}
          loading={query.isFetching}
          onClick={() => setRun((n) => n + 1)}
        >
          开始模拟
        </Button>
      </Group>
      {query.isError && (
        <Alert color="red">
          无法完成模拟。请重新打开面板，读取最新策略后再试。
        </Alert>
      )}
      {result && (
        <>
          <Alert color={result.selected ? "teal" : "orange"} role="status">
            {result.selected && (
              <>
                预计选中{" "}
                <PrivateName>
                  {accountName(result.selected, accounts)}
                </PrivateName>{" "}
                ·{" "}
              </>
            )}
            {reasons[result.reason] ?? "未记录原因"}
          </Alert>
          {!!result.candidates.length && (
            <Table.ScrollContainer minWidth={420}>
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>账号</Table.Th>
                    <Table.Th>在途</Table.Th>
                    <Table.Th>判断依据</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {result.candidates.map((c) => (
                    <Table.Tr key={c.id}>
                      <Table.Td>
                        <PrivateName>{accountName(c.id, accounts)}</PrivateName>
                      </Table.Td>
                      <Table.Td>{c.active}</Table.Td>
                      <Table.Td>
                        <Badge
                          color={
                            c.reason === "selected"
                              ? "teal"
                              : c.reason === "ready"
                                ? "blue"
                                : "gray"
                          }
                          variant="light"
                        >
                          {reasons[c.reason] ?? "未记录"}
                        </Badge>{" "}
                        {c.until && localTime(c.until)}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </>
      )}
    </Stack>
  );
}
