import { useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  Modal,
  Paper,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { accountName } from "../../shared/account-presentation";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { useManagementSession } from "../../shared/session";
import { request } from "../../shared/management";
import {
  RouteSettings,
  RouteSimulation,
  names,
  descriptions,
} from "../account-management/RouteSettings";
import type { Account } from "../account-management/api";
import { available, accountBlock } from "../account-management/pool";
import { discovery, routeStatus, scopeOf } from "./AvailabilityMatrix";
import { type Directory, type Model, parse } from "./api";
import { coverage, includesAccount, useRouteTraffic } from "./routing";
import { AccountCoverage } from "./AccountCoverage";
import { ScopeResult, type SavedScope } from "./ScopeResult";
import { ScopeEditor, joinEdit, type Edit } from "./ScopeEditor";
import styles from "./RoutingConsole.module.css";

function block(a: Account, m: Model, now: number) {
  return (
    accountBlock(a) ??
    (a.observability?.health.cooldowns?.some(
      (c) => c.model === m.id && c.untilUnixSeconds > now,
    )
      ? "冷却中"
      : null)
  );
}

export function RoutingConsole({
  directory: d,
  accounts,
  now,
  diagnose,
  initial,
  simulationModel,
  saving,
  busy,
}: {
  directory: Directory;
  accounts: Account[];
  now: number;
  diagnose: boolean;
  initial?: string;
  simulationModel?: string;
  saving: (b: boolean) => void;
  busy: boolean;
}) {
  const masked = usePrivacyMask();
  const client = useQueryClient();
  const owner = useManagementSession();
  const traffic = useRouteTraffic(true);
  const [filter, setFilter] = useState<string | null>(initial ?? null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [policy, setPolicy] = useState(false);
  const [saved, setSaved] = useState<SavedScope>();
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [cell, setCell] = useState<{ model: string; id: string } | null>(null);
  const focus = accounts.find((a) => a.id === filter);
  const account = accounts.find((a) => a.id === cell?.id);
  const model = d.active.find((m) => m.id === cell?.model);
  const routing = d.routing;
  const label = (a: Account) =>
    masked ? "账号 " + (accounts.indexOf(a) + 1) : accountName(a.id, accounts);
  const cols = focus ? [focus] : accounts;
  const summary = focus && coverage(d, focus.id, traffic);
  const ready = (m: Model) =>
    routeStatus(scopeOf(m), accounts, m.id, now).count;
  const visible = d.active.filter(
    (m) =>
      m.id.toLowerCase().includes(search.trim().toLowerCase()) &&
      (!status ||
        (status === "custom"
          ? scopeOf(m).length
          : status === "missing"
            ? focus && !includesAccount(m, focus.id)
            : status === "none"
              ? !ready(m)
              : ready(m) === 1)),
  );
  const chosen = visible.filter((m) => selected.includes(m.id));
  const counts = new Map(
    traffic.data?.models.rows.map((r) => [r.name, r.requests]),
  );
  const gaps = accounts.filter(
    (a) => a.mode === "enabled" && coverage(d, a.id, traffic).missed.length > 0,
  );
  const idle =
    !traffic.data?.truncated && routing?.effective !== "priority"
      ? accounts.filter((a) => {
          if (!available(a)) return false;
          const report = coverage(d, a.id, traffic);
          return (
            report.requests === 0 &&
            report.covered > 0 &&
            !report.missed.length &&
            report.models.some(
              (m) => report.counts.get(m.id) && !block(a, m, now),
            )
          );
        })
      : [];
  const none = d.active.filter((m) => !ready(m));
  const single = d.active.filter((m) => ready(m) === 1);
  function start(models: Model[], target?: Account) {
    if (!models.length || busy) return;
    setSaved(undefined);
    setNotice("");
    setFailure("");
    setCell(null);
    setEdit(
      target ? joinEdit(d, models, target, traffic) : { directory: d, models },
    );
  }
  async function refresh(a: Account) {
    if (!owner.session || busy) return;
    saving(true);
    setSaved(undefined);
    setNotice("");
    setFailure("");
    try {
      parse(
        await request(
          "/api/accounts/" + encodeURIComponent(a.id) + "/model-candidates",
          { method: "POST", csrf: owner.session.csrf, timeout: 35000 },
        ),
      );
      await client.refetchQueries(
        { queryKey: ["model-directory"] },
        { throwOnError: true },
      );
      setNotice("已刷新模型列表，路由范围保持不变。");
    } catch {
      setFailure("模型列表刷新失败，可继续检查账号范围。");
    } finally {
      saving(false);
    }
  }
  const accountSelect = (
    <Select
      aria-label="查看账号"
      placeholder="全部账号"
      clearable
      searchable
      value={focus?.id ?? null}
      data={accounts.map((a) => ({ value: a.id, label: label(a) }))}
      onChange={(v) => {
        setSaved(undefined);
        setFilter(v);
        setStatus(null);
        setSelected([]);
      }}
    />
  );
  return (
    <Stack>
      {saved && (
        <ScopeResult
          saved={saved}
          directory={d}
          accounts={accounts}
          traffic={traffic}
        />
      )}
      {notice && (
        <Alert color="teal" role="status">
          {notice}
        </Alert>
      )}
      {failure && (
        <Alert color="red" role="alert">
          {failure}
        </Alert>
      )}
      {!diagnose && routing && (
        <Paper p="md" withBorder>
          <Group justify="space-between">
            <Stack gap={5} className={styles.flex}>
              <Group gap="xs">
                <Title order={2} size="h4">
                  {names[routing.effective]}
                </Title>
                <Badge variant="light" tt="none">
                  {routing.strategy === "inherit" ? "继承服务配置" : "调度策略"}
                </Badge>
              </Group>
              <Text size="sm">{descriptions[routing.effective]}</Text>
              <Text size="xs" c="dimmed">
                策略只在允许的账号中选择。已有绑定和会话亲和优先。
              </Text>
            </Stack>
            <Button
              variant="default"
              disabled={busy}
              onClick={() => setPolicy(true)}
            >
              调整策略
            </Button>
          </Group>
        </Paper>
      )}
      {diagnose && (
        <Paper withBorder p="md">
          <Stack>
            <Title order={2} size="h4">
              模拟新请求
            </Title>
            {routing ? (
              <RouteSimulation
                initialModel={simulationModel}
                key={d.revision}
                accounts={accounts}
                directory={d}
              />
            ) : (
              <Text>此网关未提供模拟功能。</Text>
            )}
          </Stack>
        </Paper>
      )}
      <Paper withBorder p="md">
        <Stack gap="md">
          <Group justify="space-between">
            <Title order={2} size="h4">
              {diagnose ? "账号为什么没有流量？" : "对话模型路由"}
            </Title>
            {accountSelect}
          </Group>
          {!focus && diagnose && (
            <Text size="sm">
              选择一个账号查看模型覆盖和临时阻断。实际选路请到请求记录查看当时的证据。
            </Text>
          )}
          {!focus && idle.length > 0 && (
            <Alert color="blue" title="范围内有近期请求，账号尚无执行记录">
              <Group gap="xs">
                可核对会话绑定和调度策略。
                {idle.map((a) => (
                  <Button
                    key={a.id}
                    size="compact-sm"
                    variant="subtle"
                    onClick={() => {
                      setFilter(a.id);
                      setSearch("");
                      setStatus(null);
                    }}
                  >
                    {label(a)}
                  </Button>
                ))}
              </Group>
            </Alert>
          )}
          {!focus && gaps.length > 0 && (
            <Alert color="orange" title="近期使用的模型限制了账号范围">
              <Group gap="xs">
                选择账号核对未加入的模型。
                {gaps.map((a) => (
                  <Button
                    key={a.id}
                    size="compact-sm"
                    variant="subtle"
                    onClick={() => {
                      setFilter(a.id);
                      setSearch("");
                      setStatus("missing");
                    }}
                  >
                    {label(a)} · {coverage(d, a.id, traffic).missed.length} 个
                  </Button>
                ))}
              </Group>
            </Alert>
          )}
          {!focus && (
            <Group gap="xs">
              <Badge color="gray" variant="light">
                {d.active.length} 个模型
              </Badge>
              <Badge variant="light">{accounts.length} 个账号</Badge>
              {none.length > 0 && (
                <Button
                  size="compact-sm"
                  variant="light"
                  color="red"
                  onClick={() => {
                    setStatus("none");
                    setSearch("");
                  }}
                >
                  {none.length} 个暂无可选账号
                </Button>
              )}
              {single.length > 0 && (
                <Button
                  size="compact-sm"
                  variant="light"
                  color="orange"
                  onClick={() => {
                    setStatus("one");
                    setSearch("");
                  }}
                >
                  {single.length} 个仅一个可选账号
                </Button>
              )}
              {d.active.some((m) => scopeOf(m).length > 0) && (
                <Button
                  size="compact-sm"
                  variant="subtle"
                  onClick={() => {
                    setStatus("custom");
                    setSearch("");
                  }}
                >
                  检查指定范围
                </Button>
              )}
            </Group>
          )}
          {focus && summary && (
            <section className={styles.review} aria-label="当前账号路由">
              <Stack gap="xs">
                <Group gap="xs">
                  <Text fw={650} className="wrap-anywhere">
                    {label(focus)}
                  </Text>
                  <Badge
                    variant="light"
                    color={accountBlock(focus) ? "orange" : "teal"}
                  >
                    {accountBlock(focus) ?? "已启用"}
                  </Badge>
                  <Text size="xs">
                    {!available(focus) && !accountBlock(focus)
                      ? "额度受限"
                      : focus.observability?.quota.state === "fresh" &&
                          !focus.observability.quota.failure
                        ? "已有额度观测"
                        : "额度待核实"}
                  </Text>
                </Group>
                <AccountCoverage
                  account={focus}
                  directory={d}
                  traffic={traffic}
                />
                {!traffic.data?.truncated &&
                  summary.requests === 0 &&
                  summary.covered > 0 && (
                    <Text size="sm">
                      {routing?.effective === "priority"
                        ? "主备模式下备用账号可能处于待命状态。"
                        : "已有会话或负载差异可能影响分流，请模拟新请求核对。"}
                    </Text>
                  )}
                <Group gap="xs">
                  {!!summary.excluded.length && (
                    <Button
                      size="xs"
                      disabled={busy}
                      onClick={() => start(summary.excluded, focus)}
                    >
                      加入模型（{summary.excluded.length}）
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="default"
                    disabled={
                      busy ||
                      focus.mode !== "enabled" ||
                      focus.authorization !== "ready"
                    }
                    onClick={() => void refresh(focus)}
                  >
                    刷新模型列表
                  </Button>
                  {!masked && (
                    <Button
                      size="xs"
                      variant="subtle"
                      component={Link}
                      to={"/usage?account=" + encodeURIComponent(focus.id)}
                    >
                      查看请求记录
                    </Button>
                  )}
                </Group>
              </Stack>
            </section>
          )}
          <Group gap="xs">
            <TextInput
              aria-label="搜索模型"
              placeholder="搜索模型"
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
              className={styles.flex}
            />
            <Select
              aria-label="路由筛选"
              placeholder="全部状态"
              clearable
              value={status}
              onChange={setStatus}
              data={[
                { value: "custom", label: "指定范围" },
                { value: "none", label: "暂无可选账号" },
                { value: "one", label: "仅一个可选账号" },
                ...(focus ? [{ value: "missing", label: "未包含此账号" }] : []),
              ]}
            />
            <Button
              disabled={busy || !chosen.length}
              onClick={() => start(chosen)}
            >
              批量配置（{chosen.length}）
            </Button>
          </Group>
          <div className={styles.scroll}>
            <Table verticalSpacing="sm" horizontalSpacing="sm" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>
                    <Checkbox
                      aria-label="全选当前模型"
                      checked={
                        !!visible.length && chosen.length === visible.length
                      }
                      indeterminate={
                        chosen.length > 0 && chosen.length < visible.length
                      }
                      onChange={(e) =>
                        setSelected(
                          e.currentTarget.checked
                            ? visible.map((m) => m.id)
                            : [],
                        )
                      }
                    />
                  </Table.Th>
                  <Table.Th>模型 / 近七天执行</Table.Th>
                  <Table.Th>账号范围</Table.Th>
                  {cols.map((a) => (
                    <Table.Th key={a.id}>
                      <UnstyledButton
                        className={styles.name}
                        onClick={() => {
                          setFilter(a.id);
                          setStatus(null);
                        }}
                      >
                        {label(a)}
                      </UnstyledButton>
                    </Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {visible.map((m) => (
                  <Table.Tr key={m.id}>
                    <Table.Td>
                      <Checkbox
                        aria-label={"选择 " + m.id}
                        checked={selected.includes(m.id)}
                        onChange={(e) =>
                          setSelected(
                            e.currentTarget.checked
                              ? [...selected, m.id]
                              : selected.filter((id) => id !== m.id),
                          )
                        }
                      />
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" fw={600} className={styles.model}>
                        {m.id}
                      </Text>
                      <Text size="xs" c="dimmed">
                        {traffic.data ? (counts.get(m.id) ?? 0) + " 次" : "—"}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Button
                        variant="subtle"
                        size="compact-sm"
                        disabled={busy}
                        onClick={() => start([m])}
                      >
                        {["自动调度", "固定账号"][scopeOf(m).length] ??
                          "指定账号"}
                      </Button>
                      <Text size="xs" c={ready(m) ? "dimmed" : "red"}>
                        {ready(m)} 个可选
                      </Text>
                    </Table.Td>
                    {cols.map((a) => {
                      const allowed = includesAccount(m, a.id);
                      const stop = block(a, m, now);
                      const text = !allowed ? "已排除" : (stop ?? "可参与");
                      return (
                        <Table.Td key={a.id}>
                          <UnstyledButton
                            className={styles.cell}
                            aria-label={[m.id, label(a), text].join(" ")}
                            onClick={() => setCell({ model: m.id, id: a.id })}
                          >
                            <Text
                              size="sm"
                              fw={600}
                              c={!allowed ? "dimmed" : stop ? "orange" : "teal"}
                            >
                              {text}
                            </Text>
                            <Text size="xs" c="dimmed">
                              {discovery(d, a, m.id, now)?.[0] ?? "未核实"}
                            </Text>
                          </UnstyledButton>
                        </Table.Td>
                      );
                    })}
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </div>
          {!visible.length && (
            <Text c="dimmed" size="sm">
              没有匹配的对话模型。
            </Text>
          )}
          <Text size="xs" c="dimmed">
            {traffic.message && traffic.message + "。"}
            点击账号范围编辑，点击单元格查看原因。可选数按本地账号状态和冷却估算。未列出或未核实不阻止调度。图片模型沿用启动配置。
          </Text>
        </Stack>
      </Paper>
      {model && account && (
        <Modal
          opened
          onClose={() => setCell(null)}
          title={model.id + " · " + label(account)}
        >
          <Stack>
            <Text>
              模型列表 ·{" "}
              {discovery(d, account, model.id, now)?.[0] ?? "支持情况未核实"}
            </Text>
            <Text>
              账号状态 · {block(account, model, now) ?? "未发现本地阻断"}
              {account.observability?.health.cooldowns
                ?.filter(
                  (c) => c.model === model.id && c.untilUnixSeconds > now,
                )
                .map((c) => (
                  <span key={c.model}>
                    ，预计{" "}
                    {new Date(c.untilUnixSeconds * 1000).toLocaleString()} 恢复
                  </span>
                ))}
            </Text>
            <Text>
              路由范围 ·{" "}
              {includesAccount(model, account.id)
                ? "已包含此账号"
                : scopeOf(model).length === 1
                  ? "固定至其他账号"
                  : "未包含此账号"}
            </Text>
            <Group>
              {!includesAccount(model, account.id) && (
                <Button onClick={() => start([model], account)}>
                  加入此账号
                </Button>
              )}
              <Button variant="default" onClick={() => start([model])}>
                编辑路由
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {policy && routing && (
        <Modal
          opened
          size="lg"
          title="调整调度策略"
          withCloseButton={!busy}
          onClose={() => {
            if (!busy) setPolicy(false);
          }}
        >
          <RouteSettings
            key={d.revision}
            directory={d}
            accounts={accounts}
            setSaving={saving}
            close={() => setPolicy(false)}
          />
        </Modal>
      )}
      {edit && (
        <ScopeEditor
          edit={edit}
          accounts={accounts}
          close={() => setEdit(null)}
          saving={saving}
          done={(result) => {
            setEdit(null);
            setSelected([]);
            setSaved(result);
          }}
        />
      )}
    </Stack>
  );
}
