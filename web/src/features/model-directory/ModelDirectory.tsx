import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  Paper,
  Select,
  Stack,
  Text,
  Title,
  Tabs,
} from "@mantine/core";
import { ModelMaintenance } from "./ModelMaintenance";
import { RoutingConsole } from "./RoutingConsole";
import { Link, useLocation, useSearchParams } from "react-router";
import { ManagementError, request } from "../../shared/management";
import { useManagementSession } from "../../shared/session";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { PageHeader } from "../../shared/ui/PageHeader";
import { ErrorState, LoadingState } from "../../shared/ui/States";
import { localTime } from "../../shared/presentation";
import { fetchAccounts } from "../account-management/api";
import styles from "./ModelDirectory.module.css";

import { parse, fetchDirectory, type Model } from "./api";
import { ScopeFields, ScopeSummary, type ScopeDraft } from "./ModelScope";
import { AvailabilityMatrix, scopeOf } from "./AvailabilityMatrix";
import { CatalogCompatibility } from "./CatalogCompatibility";
// Standard input/output rates in USD per million tokens.
const referenceRates = new Map<string, readonly [number, number]>([
  ["gpt-5.6-luna", [0.2, 1.2]],
  ["gpt-5.6-terra", [2, 12]],
  ["gpt-6-luna", [0.1, 0.5]],
  ["gpt-6-sol", [2, 10]],
  ["gpt-6.1-sol", [2, 10]],
  ["gpt-6.1-terra", [1, 5]],
]);

const maximumRateUSD = 500;

function rateInMicros(value: number | string) {
  if (typeof value === "string" && !/^\d+(\.\d{0,6})?$/.test(value))
    return null;
  const rate = Number(value);
  return rate >= 0 && rate <= maximumRateUSD
    ? Math.round(rate * 1_000_000)
    : null;
}

type ReasoningDraft = { allowed: string[]; preferred: string | null };

function supportedEfforts(model: Model) {
  return model.supportedReasoningEfforts ?? model.reasoningEfforts;
}

function reasoningBody(model: Model, value: ReasoningDraft) {
  const savedRange = model.configuredReasoningEfforts;
  const keepsSavedRange =
    savedRange?.length === value.allowed.length &&
    savedRange.every((effort) => value.allowed.includes(effort));
  return {
    allowedReasoningEfforts:
      !keepsSavedRange &&
      value.allowed.length === supportedEfforts(model).length
        ? null
        : value.allowed,
    defaultReasoningEffort: value.preferred,
  };
}

function ReasoningFields({
  model,
  value,
  onChange,
  disabled,
}: {
  model: Model;
  value: ReasoningDraft;
  onChange: (draft: ReasoningDraft) => void;
  disabled: boolean;
}) {
  const efforts = supportedEfforts(model);
  const narrowed = reasoningBody(model, value).allowedReasoningEfforts !== null;
  const profileDefault = model.profileDefaultReasoningEffort;
  const autoEffort =
    profileDefault && value.allowed.includes(profileDefault)
      ? profileDefault
      : narrowed
        ? efforts.find((effort) => value.allowed.includes(effort))
        : undefined;
  return (
    <>
      <Checkbox.Group
        label="可选档位"
        value={value.allowed}
        onChange={(allowed) =>
          onChange({
            ...value,
            allowed,
            preferred:
              value.preferred && allowed.includes(value.preferred)
                ? value.preferred
                : null,
          })
        }
      >
        <Group gap="sm" mt={6}>
          {efforts.map((effort) => (
            <Checkbox
              key={effort}
              value={effort}
              label={effort}
              disabled={disabled}
            />
          ))}
        </Group>
      </Checkbox.Group>
      <Select
        label="默认档位"
        value={value.preferred ?? ""}
        data={[
          {
            value: "",
            label: autoEffort ? `自动 · ${autoEffort}` : "跟随模型",
          },
          ...efforts.filter((effort) => value.allowed.includes(effort)),
        ]}
        allowDeselect={false}
        disabled={disabled || !value.allowed.length}
        onChange={(effort) => onChange({ ...value, preferred: effort || null })}
      />
      <Text size="sm" c="dimmed">
        此设置适用于使用此模型的所有 Key。Key 自身的限制仍会生效。
      </Text>
      {narrowed && value.allowed.length > 0 && (
        <Alert color="yellow">
          收窄范围后，请求必须显式指定获准档位。若某个 Key
          没有任何获准档位，客户端目录将不再显示此模型。
        </Alert>
      )}
    </>
  );
}

const states = {
  enabled: { label: "已启用", action: "停用", color: "green" },
  retired: { label: "已停用", action: "重新启用", color: "gray" },
  candidate: { label: "可启用", action: "审核并启用", color: "blue" },
  incomplete: { label: "资料不完整", action: "查看缺项", color: "yellow" },
};

export function ModelDirectory() {
  const owner = useManagementSession();
  const queryClient = useQueryClient();
  const masked = usePrivacyMask();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [selection, setSelection] = useState<{
    key: string;
    id: string | null;
  }>();
  const routeAccount =
    selection?.key === location.key
      ? selection.id
      : (location.state?.routeAccount ?? null);
  const tab =
    params.get("view") === "routes"
      ? "routes"
      : params.get("view") === "diagnosis"
        ? "diagnosis"
        : "catalog";
  const focus = location.state?.diagnose as
    { model?: string; keyId?: string; past?: string } | undefined;
  const [account, setAccount] = useState<string | null>(null);
  const [scopeOnly, setScopeOnly] = useState(false);
  const [scope, setScope] = useState<ScopeDraft>({ automatic: true, ids: [] });
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 15000);
    return () => clearInterval(timer);
  }, []);
  const [selected, setSelected] = useState<Model | null>(null);
  const [rateEdit, setRateEdit] = useState<{
    model: string;
    revision: number;
  } | null>(null);
  const [rateError, setRateError] = useState("");
  const [reasoning, setReasoning] = useState<
    (ReasoningDraft & { model: Model; revision: number }) | null
  >(null);
  const [activationReasoning, setActivationReasoning] =
    useState<ReasoningDraft | null>(null);
  const [approvedRevision, setApprovedRevision] = useState(0);
  const [reasoningError, setReasoningError] = useState("");
  const [resetReasoning, setResetReasoning] = useState(false);
  const [approvedCandidateRevision, setApprovedCandidateRevision] = useState<
    string | null
  >(null);
  const [input, setInput] = useState<number | string>("");
  const [output, setOutput] = useState<number | string>("");
  const [working, setWorking] = useState<
    "refresh" | "save" | "maintenance" | null
  >(null);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [profileReview, setProfileReview] = useState<{
    model: Model;
    revision: number;
    candidateRevision: string;
  } | null>(null);
  const [confirmProfileReset, setConfirmProfileReset] = useState(false);
  const query = useQuery({
    queryKey: ["model-directory"],
    queryFn: ({ signal }) => fetchDirectory(signal),
    enabled: !!owner.session,
    refetchInterval: (q) =>
      q.state.data?.autoDiscovery && !working ? 60000 : false,
    refetchIntervalInBackground: false,
  });
  const accounts = useQuery({
    queryKey: ["model-directory-accounts"],
    refetchInterval: 30000,
    queryFn: ({ signal }) => fetchAccounts(signal),
    enabled: !!owner.session && !!query.data,
  });
  const data = query.data;
  const activeAccounts = (accounts.data ?? []).filter(
    (item) => item.mode === "enabled" && item.authorization === "ready",
  );
  const labels = activeAccounts.map((item, index) => ({
    value: item.id,
    label: masked ? `账号 ${index + 1}` : item.displayName || item.id,
  }));
  const chosen = account ?? labels[0]?.value ?? null;
  const observed = labels.find((item) => item.value === data?.account)?.label;

  async function refresh() {
    if (!chosen || !owner.session || working) return;
    setWorking("refresh");
    setFailure("");
    setNotice("");
    try {
      parse(
        await request(
          "/api/accounts/" + encodeURIComponent(chosen) + "/model-candidates",
          {
            method: "POST",
            csrf: owner.session.csrf,
            timeout: 35000,
          },
        ),
      );
      await query.refetch({ throwOnError: true });
      setNotice("候选模型已刷新。");
    } catch {
      setFailure("刷新失败。可继续查看上次获取的候选。");
    } finally {
      setWorking(null);
    }
  }

  const inputMicros = rateInMicros(input);
  const outputMicros = rateInMicros(output);
  const ratesValid = inputMicros !== null && outputMicros !== null;

  async function apply() {
    if (!selected || !data || !owner.session || working) return;
    const routeAccounts = scope.automatic ? [] : scope.ids;
    if (
      (scopeOnly || selected.state !== "enabled") &&
      !scope.automatic &&
      !scope.ids.length
    )
      return;
    const newModel = selected.state === "candidate";
    if (newModel && !ratesValid) return;
    if (selected.resetReasoningRequired && !resetReasoning) return;
    if (activationReasoning && !activationReasoning.allowed.length) return;
    setWorking("save");
    setFailure("");
    setNotice("");
    try {
      parse(
        await request(scopeOnly ? "/api/models/scope" : "/api/models", {
          method: "PUT",
          csrf: owner.session.csrf,
          body: scopeOnly
            ? { revision: approvedRevision, model: selected.id, routeAccounts }
            : {
                ...(selected.state !== "enabled" ? { routeAccounts } : {}),
                revision: approvedRevision,
                model: selected.id,
                enabled: selected.state !== "enabled",
                ...(activationReasoning
                  ? reasoningBody(selected, activationReasoning)
                  : {}),
                ...(selected.resetReasoningRequired && resetReasoning
                  ? { resetReasoningSettings: true }
                  : {}),
                ...(selected.state !== "enabled" && approvedCandidateRevision
                  ? { candidateRevision: approvedCandidateRevision }
                  : {}),
                ...(newModel
                  ? {
                      inputMicrosPerMillion: inputMicros,
                      outputMicrosPerMillion: outputMicros,
                    }
                  : {}),
              },
        }),
      );
      setSelected(null);
      await query.refetch({ throwOnError: true });
      setNotice(
        scopeOnly
          ? "模型路由已更新。"
          : selected.state === "enabled"
            ? "模型已停用。"
            : "模型已启用，可在 Key 权限中选择。",
      );
    } catch (error) {
      setSelected(null);
      setFailure(
        error instanceof ManagementError && error.status === 409
          ? approvedCandidateRevision
            ? selected.state === "retired"
              ? "候选已过期或账号、目录已变化。请刷新候选，或使用已保存资料重新启用。"
              : "候选已过期或账号、目录已变化。请刷新候选并重新核对。"
            : "模型目录已变化。已重新读取，请核对账号范围后重试。"
          : "无法确认保存结果。请核对最新目录。",
      );
      await query.refetch();
    } finally {
      setWorking(null);
    }
  }

  async function saveRates() {
    if (!rateEdit || !owner.session || working || !ratesValid) return;
    setWorking("save");
    setRateError("");
    setNotice("");
    setFailure("");
    try {
      await queryClient.cancelQueries({
        queryKey: ["model-directory"],
        exact: true,
      });
      const next = parse(
        await request("/api/models/rates", {
          method: "PUT",
          csrf: owner.session.csrf,
          body: {
            ...rateEdit,
            inputMicrosPerMillion: inputMicros,
            outputMicrosPerMillion: outputMicros,
          },
        }),
      );
      queryClient.setQueryData(["model-directory"], next);
      setRateEdit(null);
      setNotice("模型费率已保存。");
    } catch (error) {
      setRateError(
        error instanceof ManagementError && error.status === 409
          ? "目录已变化，请关闭后重新打开费率编辑。"
          : "无法确认保存结果。请关闭编辑后核对最新目录。",
      );
      await query.refetch();
    } finally {
      setWorking(null);
    }
  }

  async function saveReasoning() {
    if (!reasoning || !owner.session || working || !reasoning.allowed.length)
      return;
    setWorking("save");
    setReasoningError("");
    setNotice("");
    setFailure("");
    try {
      await queryClient.cancelQueries({
        queryKey: ["model-directory"],
        exact: true,
      });
      const next = parse(
        await request("/api/models/reasoning", {
          method: "PUT",
          csrf: owner.session.csrf,
          body: {
            revision: reasoning.revision,
            model: reasoning.model.id,
            ...reasoningBody(reasoning.model, reasoning),
          },
        }),
      );
      queryClient.setQueryData(["model-directory"], next);
      setReasoning(null);
      setNotice("推理设置已保存。");
    } catch (error) {
      setReasoningError(
        error instanceof ManagementError && error.status === 409
          ? "目录已变化，请关闭设置后重新打开。"
          : "无法确认保存结果。请关闭设置后核对最新目录。",
      );
      await query.refetch();
    } finally {
      setWorking(null);
    }
  }

  async function saveProfile() {
    if (!profileReview || !owner.session || working) return;
    if (
      profileReview.model.profileUpdate?.resetReasoningRequired &&
      !confirmProfileReset
    )
      return;
    setWorking("save");
    setFailure("");
    setNotice("");
    try {
      await queryClient.cancelQueries({
        queryKey: ["model-directory"],
        exact: true,
      });
      const next = parse(
        await request("/api/models/profile", {
          method: "PUT",
          csrf: owner.session.csrf,
          body: {
            model: profileReview.model.id,
            revision: profileReview.revision,
            candidateRevision: profileReview.candidateRevision,
            ...(confirmProfileReset ? { resetReasoningSettings: true } : {}),
          },
        }),
      );
      queryClient.setQueryData(["model-directory"], next);
      setNotice("模型资料已更新。");
    } catch (error) {
      setFailure(
        error instanceof ManagementError && error.status === 409
          ? "模型目录或账号已变化。请刷新候选并重新核对资料。"
          : "无法确认更新结果，请核对最新目录。",
      );
      await query.refetch();
    } finally {
      setProfileReview(null);
      setWorking(null);
    }
  }

  const rateFields = (
    <>
      <NumberInput
        label="输入费率（美元／百万 Token）"
        disabled={working !== null}
        min={0}
        max={maximumRateUSD}
        allowNegative={false}
        decimalScale={6}
        step={0.01}
        value={input}
        onChange={setInput}
      />
      <NumberInput
        label="输出费率（美元／百万 Token）"
        disabled={working !== null}
        min={0}
        max={maximumRateUSD}
        allowNegative={false}
        decimalScale={6}
        step={0.01}
        value={output}
        onChange={setOutput}
      />
    </>
  );

  function openModel(original: Model, only = false, update = false) {
    if (!data) return;
    const item =
      update && original.profileUpdate
        ? { ...original, ...original.profileUpdate }
        : original;
    const ids = scopeOf(original);
    setScopeOnly(only);
    setScope({ automatic: ids.length === 0, ids });
    setSelected(item);
    setApprovedRevision(data.revision);
    setActivationReasoning(
      !only &&
        (item.state === "candidate" || item.state === "retired") &&
        supportedEfforts(item).length > 0
        ? {
            allowed: item.resetReasoningRequired
              ? supportedEfforts(item)
              : item.reasoningEfforts,
            preferred: item.resetReasoningRequired
              ? null
              : (item.configuredDefaultReasoningEffort ?? null),
          }
        : null,
    );
    setResetReasoning(false);
    setApprovedCandidateRevision(
      update || item.state === "candidate"
        ? (data.candidateRevision ?? null)
        : null,
    );
    const [input, output] = referenceRates.get(item.id) ?? [0, 0];
    setInput(input.toFixed(2));
    setOutput(output.toFixed(2));
  }
  function row(item: Model) {
    const inputRate = item.inputMicrosPerMillion;
    const outputRate = item.outputMicrosPerMillion;
    const editable =
      item.state === "enabled" &&
      inputRate !== undefined &&
      outputRate !== undefined;
    const state = states[item.state];
    return (
      <Group
        key={item.id}
        px="md"
        py="sm"
        justify="space-between"
        gap="xs"
        className={styles.row}
      >
        <Stack gap={4}>
          <Text size="sm" fw={650} className={styles.modelID}>
            {item.id}
          </Text>
          {(item.state === "enabled" || item.state === "retired") && (
            <ScopeSummary
              ids={scopeOf(item)}
              model={item.id}
              accounts={accounts.data}
              now={now}
            />
          )}
          {item.state === "retired" && !masked && (
            <Button
              component={Link}
              variant="subtle"
              size="compact-xs"
              to="/models"
              state={{ diagnose: { model: item.id } }}
            >
              诊断模型
            </Button>
          )}
          {editable && (
            <Group gap="xs">
              {item.visionInput && <Badge variant="light">视觉输入</Badge>}
              {item.contextWindow != null && (
                <Text size="xs" c="dimmed">
                  上下文 {item.contextWindow.toLocaleString("zh-CN")}
                </Text>
              )}
              {item.reasoningEfforts.length > 0 && (
                <Text size="xs" c="dimmed">
                  可选档位 {item.reasoningEfforts.join(" · ")}
                </Text>
              )}
              {!masked && (
                <Button
                  component={Link}
                  variant="subtle"
                  size="compact-xs"
                  to="/models"
                  state={{ diagnose: { model: item.id } }}
                >
                  诊断模型
                </Button>
              )}
              <Button
                component={Link}
                variant="subtle"
                size="compact-xs"
                to={"/usage?model=" + encodeURIComponent(item.id)}
              >
                用量统计
              </Button>
              <Button
                component={Link}
                variant="subtle"
                size="compact-xs"
                to={
                  "/usage?view=performance&model=" + encodeURIComponent(item.id)
                }
              >
                性能分析
              </Button>
            </Group>
          )}
          {item.defaultReasoningEffort && (
            <Text size="xs" c="dimmed">
              默认 {item.defaultReasoningEffort}
            </Text>
          )}
          {editable && (
            <Text size="xs" c="dimmed">
              输入 {inputRate / 1_000_000} · 输出 {outputRate / 1_000_000}{" "}
              美元／百万 Token
            </Text>
          )}
          <Group gap={5}>
            {item.reasoningEfforts.map((effort) => (
              <Badge key={effort} size="sm" color="gray" variant="light">
                {effort}
              </Badge>
            ))}
          </Group>
        </Stack>
        <Group gap="xs">
          {(item.state === "enabled" || item.state === "retired") && (
            <Button
              variant="subtle"
              size="compact-sm"
              disabled={!!working}
              onClick={() => openModel(item, true)}
            >
              编辑路由
            </Button>
          )}
          {item.state === "retired" &&
            item.profileUpdate &&
            data?.candidateRevision && (
              <Button
                variant="subtle"
                size="compact-sm"
                disabled={!!working}
                onClick={() => openModel(item, false, true)}
              >
                更新资料并启用
              </Button>
            )}
          {item.state === "enabled" &&
            item.profileUpdate &&
            data?.candidateRevision && (
              <Button
                variant="subtle"
                size="compact-sm"
                disabled={working !== null}
                onClick={() => {
                  if (!data?.candidateRevision) return;
                  setConfirmProfileReset(false);
                  setProfileReview({
                    model: item,
                    revision: data.revision,
                    candidateRevision: data.candidateRevision,
                  });
                }}
              >
                资料更新
              </Button>
            )}
          <Badge color={state.color} variant="light">
            {state.label}
          </Badge>
          {editable && (
            <Button
              variant="subtle"
              size="compact-sm"
              disabled={working !== null}
              onClick={() => {
                if (!data) return;
                setInput(inputRate / 1_000_000);
                setOutput(outputRate / 1_000_000);
                setRateError("");
                setRateEdit({ model: item.id, revision: data.revision });
              }}
            >
              编辑费率
            </Button>
          )}
          {item.state === "enabled" &&
            (item.supportedReasoningEfforts ?? item.reasoningEfforts).length >
              0 && (
              <Button
                variant="subtle"
                size="compact-sm"
                disabled={working !== null}
                onClick={() => {
                  if (!data) return;
                  setReasoningError("");
                  setReasoning({
                    model: item,
                    revision: data.revision,
                    allowed: item.reasoningEfforts,
                    preferred: item.configuredDefaultReasoningEffort ?? null,
                  });
                }}
              >
                推理设置
              </Button>
            )}
          <Button
            variant="subtle"
            size="compact-sm"
            disabled={working !== null}
            onClick={() => {
              if (!data) return;
              openModel(item);
            }}
          >
            {state.action}
          </Button>
        </Group>
      </Group>
    );
  }

  if (!owner.session) return null;
  const unavailable =
    query.error instanceof ManagementError && query.error.status === 404;
  return (
    <>
      <PageHeader
        title="模型与路由"
        actions={
          tab === "catalog" && (
            <Button component={Link} to="/keys" variant="default">
              访问密钥
            </Button>
          )
        }
      />
      {!data &&
        (unavailable ? (
          <Alert>模型目录管理适用于订阅账号池。</Alert>
        ) : query.isError ? (
          <ErrorState retry={() => void query.refetch()}>
            无法读取模型目录。
          </ErrorState>
        ) : (
          <LoadingState />
        ))}
      {data && (
        <Stack>
          <Tabs
            value={tab}
            onChange={(next) => {
              if (next && !working) {
                setParams(next === "catalog" ? {} : { view: next }, {
                  state: next === "catalog" ? null : { routeAccount },
                });
                setNotice("");
                setFailure("");
              }
            }}
          >
            <Tabs.List>
              {[
                ["catalog", "模型管理"],
                ["routes", "路由配置"],
                ["diagnosis", "路由诊断"],
              ].map(([value, label]) => (
                <Tabs.Tab key={value} value={value} disabled={!!working}>
                  {label}
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs>
          {failure && (
            <Alert color="red" role="alert">
              {failure}
            </Alert>
          )}
          {notice && (
            <Alert color="blue" role="status">
              {notice}
            </Alert>
          )}
          {data.historyCount === null && (
            <Alert color="orange">
              配置历史不可用。本次运行仍可修改模型，但不会保存历史快照。请检查历史表并在维护后重新加载。
            </Alert>
          )}
          {data.observationsDegraded && (
            <Alert color="orange">
              发现记录无法持久化。本次运行仍会使用新观测，重启后需要重新获取。
            </Alert>
          )}
          {query.isRefetchError && (
            <Alert color="orange">
              目录刷新失败，当前显示上次读取的快照。
              <Button variant="subtle" onClick={() => void query.refetch()}>
                重试
              </Button>
            </Alert>
          )}
          {(tab === "catalog" || focus) && (
            <CatalogCompatibility
              key={location.key}
              focus={focus}
              directory={data}
              accounts={accounts.data ?? []}
              csrf={owner.session.csrf}
            />
          )}
          {tab !== "catalog" ? (
            accounts.isError ? (
              <ErrorState retry={() => void accounts.refetch()}>
                无法读取账号。
              </ErrorState>
            ) : accounts.data ? (
              <RoutingConsole
                key={location.key}
                accounts={accounts.data}
                directory={data}
                now={now}
                filter={routeAccount}
                setFilter={(id) => setSelection({ key: location.key, id })}
                simulationModel={location.state?.simulationModel}
                diagnose={tab === "diagnosis"}
                busy={!!working}
                saving={(v) => setWorking(v ? "maintenance" : null)}
              />
            ) : (
              <LoadingState />
            )
          ) : (
            <>
              {!masked && accounts.data && (
                <ModelMaintenance
                  onSaving={(active) =>
                    setWorking(active ? "maintenance" : null)
                  }
                  onFailure={(message) => {
                    setNotice("");
                    setFailure(message);
                  }}
                  onSaved={(message) => {
                    setFailure("");
                    setNotice(message);
                  }}
                  key={[data.revision, data.candidateRevision].join("/")}
                  directory={data}
                  accounts={accounts.data}
                  csrf={owner.session.csrf}
                  now={now}
                  busy={!!working}
                />
              )}
              {accounts.data && accounts.data.length > 0 && (
                <AvailabilityMatrix directory={data} accounts={accounts.data} />
              )}
              <Paper withBorder>
                <Group p="md" justify="space-between" align="flex-start">
                  <Stack gap={4}>
                    <Title order={2} size="h4">
                      账号发现
                    </Title>
                    <Text c="dimmed" size="sm">
                      {data.fetchedAt
                        ? [observed, localTime(data.fetchedAt)]
                            .filter(Boolean)
                            .join(" · ")
                        : "刷新账号可见的模型候选"}
                    </Text>
                  </Stack>
                  <Group gap="xs">
                    <Select
                      aria-label="发现账号"
                      placeholder="没有可选账号"
                      data={labels}
                      value={chosen}
                      onChange={setAccount}
                      disabled={working !== null || !labels.length}
                    />
                    <Button
                      loading={working === "refresh"}
                      disabled={!chosen || working === "save"}
                      onClick={() => void refresh()}
                    >
                      刷新候选
                    </Button>
                  </Group>
                </Group>
                {accounts.isError && (
                  <Text px="md" pb="md" c="red">
                    无法读取订阅账号。
                  </Text>
                )}
                {data.candidates.length ? (
                  data.candidates.map(row)
                ) : (
                  <Text size="sm" c="dimmed" px="md" pb="md">
                    {data.fetchedAt
                      ? "没有新增候选。"
                      : "选择账号并刷新后，可审核新增模型。"}
                  </Text>
                )}
              </Paper>
              <Paper withBorder>
                <Stack p="md" gap={4}>
                  <Title order={2} size="h4">
                    网关模型
                  </Title>
                  <Text c="dimmed" size="sm">
                    对话 {data.active.length} 个已启用 · 图片{" "}
                    {data.imageModels.length} 个已启用
                  </Text>
                </Stack>
                {[...data.active, ...data.retired].map(row)}
                {data.imageModels.map((id) => (
                  <Group
                    key={id}
                    px="md"
                    py="sm"
                    justify="space-between"
                    className={styles.row}
                  >
                    <Stack gap={4}>
                      <Text size="sm" fw={650}>
                        {id}
                      </Text>
                      <Text c="dimmed" size="xs">
                        图片生成与参考图编辑
                      </Text>
                    </Stack>
                    <Badge color="green" variant="light">
                      已启用
                    </Badge>
                  </Group>
                ))}
              </Paper>
            </>
          )}
        </Stack>
      )}
      <Modal
        removeScrollProps={{ removeScrollBar: false }}
        opened={profileReview !== null}
        onClose={() => !working && setProfileReview(null)}
        title="更新模型资料"
      >
        {profileReview?.model.profileUpdate &&
          (() => {
            const previous = profileReview.model;
            const next = previous.profileUpdate!;
            const window = (value?: number | null) =>
              value == null ? "未提供" : value.toLocaleString();
            return (
              <Stack>
                <Text fw={650}>{previous.id}</Text>
                <Text size="sm">
                  上下文窗口 {window(previous.contextWindow)} →{" "}
                  {window(next.contextWindow)}
                </Text>
                <Text size="sm">
                  最大窗口 {window(previous.maxContextWindow)} →{" "}
                  {window(next.maxContextWindow)}
                </Text>
                <Text size="sm">
                  支持档位 {supportedEfforts(previous).join(" / ") || "未提供"}{" "}
                  → {supportedEfforts(next).join(" / ") || "未提供"}
                </Text>
                <Text size="sm">
                  视觉输入 {previous.visionInput ? "支持" : "不支持"} →{" "}
                  {next.visionInput ? "支持" : "不支持"}
                </Text>
                {previous.visionInput !== next.visionInput && (
                  <Alert color="yellow">
                    {next.visionInput
                      ? "获视觉输入权限且可使用该模型的 Key 将可以处理图片。"
                      : "相关 Key 将无法再通过该模型处理图片。"}
                  </Alert>
                )}
                <Text size="sm" c="dimmed">
                  同时更新上游指导和其他模型能力资料。费率沿用当前设置。
                </Text>
                {next.resetReasoningRequired && (
                  <Checkbox
                    label="原推理设置与新资料不兼容，确认重置为新模型默认范围"
                    checked={confirmProfileReset}
                    disabled={working !== null}
                    onChange={(event) =>
                      setConfirmProfileReset(event.currentTarget.checked)
                    }
                  />
                )}
                <Group justify="flex-end">
                  <Button
                    variant="default"
                    disabled={working !== null}
                    onClick={() => setProfileReview(null)}
                  >
                    取消
                  </Button>
                  <Button
                    loading={working === "save"}
                    disabled={
                      working !== null ||
                      (!!next.resetReasoningRequired && !confirmProfileReset)
                    }
                    onClick={() => void saveProfile()}
                  >
                    确认更新
                  </Button>
                </Group>
              </Stack>
            );
          })()}
      </Modal>
      <Modal
        removeScrollProps={{ removeScrollBar: false }}
        opened={rateEdit !== null}
        onClose={() => !working && setRateEdit(null)}
        title="编辑模型费率"
      >
        {rateEdit && (
          <Stack>
            <Text fw={650}>{rateEdit.model}</Text>
            {rateFields}
            {rateError && <Alert color="red">{rateError}</Alert>}
            <Group justify="flex-end">
              <Button
                variant="default"
                disabled={working !== null}
                onClick={() => setRateEdit(null)}
              >
                取消
              </Button>
              <Button
                loading={working === "save"}
                disabled={!ratesValid || !!rateError}
                onClick={() => void saveRates()}
              >
                保存
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
      <Modal
        removeScrollProps={{ removeScrollBar: false }}
        opened={reasoning !== null}
        onClose={() => !working && setReasoning(null)}
        title="推理设置"
      >
        {reasoning && (
          <Stack>
            <Text fw={650}>{reasoning.model.id}</Text>
            <ReasoningFields
              model={reasoning.model}
              value={reasoning}
              onChange={(value) => setReasoning({ ...reasoning, ...value })}
              disabled={working !== null}
            />
            {reasoningError && <Alert color="red">{reasoningError}</Alert>}
            <Group justify="flex-end">
              <Button
                variant="default"
                disabled={working !== null}
                onClick={() => setReasoning(null)}
              >
                取消
              </Button>
              <Button
                loading={working === "save"}
                disabled={!reasoning.allowed.length || !!reasoningError}
                onClick={() => void saveReasoning()}
              >
                保存
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
      <Modal
        removeScrollProps={{ removeScrollBar: false }}
        opened={selected !== null}
        onClose={() => !working && setSelected(null)}
        title={
          scopeOnly
            ? "编辑模型路由"
            : selected?.state === "incomplete"
              ? "待补齐模型资料"
              : selected?.state === "enabled"
                ? "停用模型"
                : "启用模型"
        }
      >
        {selected && (
          <Stack>
            <Text fw={650}>{selected.id}</Text>
            {(scopeOnly ||
              selected.state === "retired" ||
              selected.state === "candidate") &&
              data && (
                <>
                  {!scopeOnly && selected.state === "retired" && (
                    <Text size="sm">
                      {approvedCandidateRevision
                        ? "使用本次发现的资料，保留原有费率。"
                        : "使用已保存的模型资料和费率，无需刷新原账号。"}
                    </Text>
                  )}
                  <ScopeFields
                    value={scope}
                    onChange={setScope}
                    model={selected.id}
                    directory={data}
                    accounts={accounts.data}
                    now={now}
                  />
                </>
              )}
            {!scopeOnly && (
              <>
                <Text size="sm">
                  视觉输入：{selected.visionInput ? "支持" : "未启用"}
                </Text>
                {selected.state === "retired" &&
                  selected.previousVisionInput != null &&
                  selected.previousVisionInput !== selected.visionInput && (
                    <Alert color="yellow">
                      {selected.visionInput
                        ? "此模型新增视觉输入能力。已选择此模型且获视觉输入权限的 Key 将可以处理图片。"
                        : "此模型不再提供视觉输入，相关 Key 将不能通过此模型处理图片。"}
                    </Alert>
                  )}
                {selected.state === "candidate" && selected.visionInput && (
                  <Text size="sm" c="dimmed">
                    已获视觉输入权限且跟随全部模型的 Key 可使用此模型处理图片。
                  </Text>
                )}
                {selected.resetReasoningRequired && (
                  <Checkbox
                    label="新模型资料与原推理设置不兼容，确认按新资料重置档位后启用"
                    checked={resetReasoning}
                    disabled={working !== null}
                    onChange={(event) =>
                      setResetReasoning(event.currentTarget.checked)
                    }
                  />
                )}
                {activationReasoning && (
                  <ReasoningFields
                    model={selected}
                    value={activationReasoning}
                    onChange={setActivationReasoning}
                    disabled={working !== null}
                  />
                )}
                <Alert color="yellow">
                  {selected.state === "incomplete"
                    ? "缺少完整 Codex profile。补齐并审核后可启用。"
                    : selected.state === "enabled"
                      ? "停用后，使用该模型的新请求会被拒绝。"
                      : "启用后，选择「全部模型」的 Key 会自动获得此模型。"}
                </Alert>
                {selected.state === "candidate" && (
                  <Stack gap="xs">
                    <Text size="sm" c="dimmed">
                      {referenceRates.has(selected.id)
                        ? "已预填公开参考价，可修改。"
                        : "暂无参考价，预填 0，可修改。"}
                    </Text>
                    {rateFields}
                  </Stack>
                )}
              </>
            )}
            <Group justify="flex-end">
              <Button
                variant="default"
                disabled={working !== null}
                onClick={() => setSelected(null)}
              >
                {selected.state === "incomplete" ? "关闭" : "取消"}
              </Button>
              {selected.state !== "incomplete" && (
                <Button
                  loading={working === "save"}
                  onClick={() => void apply()}
                  disabled={
                    ((scopeOnly || selected.state !== "enabled") &&
                      !scope.automatic &&
                      !scope.ids.length) ||
                    activationReasoning?.allowed.length === 0 ||
                    (selected.resetReasoningRequired && !resetReasoning) ||
                    (selected.state === "candidate" && !ratesValid)
                  }
                >
                  {scopeOnly
                    ? "保存路由"
                    : selected.state === "enabled"
                      ? "确认停用"
                      : "确认启用"}
                </Button>
              )}
            </Group>
          </Stack>
        )}
      </Modal>
    </>
  );
}
