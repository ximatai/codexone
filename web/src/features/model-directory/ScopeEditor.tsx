import { useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Group,
  Modal,
  Radio,
  Stack,
  Text,
} from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useManagementSession } from "../../shared/session";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { accountName } from "../../shared/account-presentation";
import { ManagementError, request } from "../../shared/management";
import type { Account } from "../account-management/api";
import { parse, type Directory, type Model } from "./api";
import { scopeOf, discovery, routeStatus } from "./AvailabilityMatrix";
import type { SavedScope } from "./ScopeResult";
import { includesAccount, type Traffic } from "./routing";
import { ScopeFields } from "./ModelScope";

export type Edit = {
  directory: Directory;
  models: Model[];
  account?: Account;
  counts?: Map<string | null, number>;
};

// Freeze eligibility when the dialog opens. A late response must never
// change a selection the operator has already reviewed.
export function joinEdit(
  directory: Directory,
  models: Model[],
  account: Account,
  traffic: Traffic,
): Edit {
  const data = traffic.data;
  const counts =
    data && !data.truncated && data.overall.requests > 0
      ? new Map(data.models.rows.map((row) => [row.name, row.requests]))
      : undefined;
  return {
    directory,
    account,
    counts,
    models: counts
      ? [...models].sort(
          (a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0),
        )
      : models,
  };
}
export function ScopeEditor({
  edit,
  accounts,
  close,
  saving,
  done,
}: {
  edit: Edit;
  accounts: Account[];
  close: () => void;
  saving: (value: boolean) => void;
  done: (result: SavedScope) => void;
}) {
  const { directory, models, account, counts } = edit;
  const session = useManagementSession();
  const client = useQueryClient();
  const masked = usePrivacyMask();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [preview, setPreview] = useState(false);
  const [selected, setSelected] = useState(() =>
    models
      .filter((m) => !account || (!masked && counts?.get(m.id)))
      .map((m) => m.id),
  );
  const [action, setAction] = useState(
    account ? "join" : models.length === 1 ? "edit" : "auto",
  );
  const ids = models.length === 1 ? scopeOf(models[0]) : [];
  const [scope, setScope] = useState({
    automatic: models.length === 1 && !ids.length,
    ids,
  });
  const now = Date.now() / 1000;
  const label = (id: string) =>
    masked
      ? "账号 " + (accounts.findIndex((a) => a.id === id) + 1)
      : accountName(id, accounts);
  const names = (list: string[]) =>
    list.length ? list.map(label).join("、") : "自动调度";
  const changes = models
    .filter((m) => selected.includes(m.id))
    .map((m) => {
      const old = scopeOf(m);
      const next =
        action === "join" && account
          ? includesAccount(m, account.id)
            ? old
            : [...old, account.id]
          : action === "auto" || scope.automatic
            ? []
            : scope.ids;
      return { model: m.id, routeAccounts: next };
    })
    .filter((c) => {
      const old = scopeOf(models.find((m) => m.id === c.model)!);
      return (
        old.length !== c.routeAccounts.length ||
        old.some((id) => !c.routeAccounts.includes(id))
      );
    });
  const body = { revision: directory.revision, changes };
  const oversized =
    new TextEncoder().encode(JSON.stringify(body)).length > 8192;
  const invalid =
    oversized ||
    !changes.length ||
    changes.some((c) => c.routeAccounts.length > 64) ||
    (action === "edit" && !scope.automatic && !scope.ids.length);
  async function save() {
    if (busy || invalid || stale || !session.session) return;
    setBusy(true);
    saving(true);
    setError("");
    try {
      const data = parse(
        await request("/api/models/scopes", {
          method: "PUT",
          csrf: session.session.csrf,
          body,
        }),
      );
      await client.cancelQueries({ queryKey: ["model-directory"] });
      client.setQueryData<Directory>(["model-directory"], (old) =>
        old && old.revision > data.revision ? old : data,
      );
      void client.invalidateQueries({ queryKey: ["key-options"] });
      void client.invalidateQueries({ queryKey: ["overview"] });
      done({
        before: directory,
        revision: data.revision,
        models: changes.map((c) => c.model),
        accountId: account?.id,
      });
    } catch (e) {
      const status = e instanceof ManagementError ? e.status : 0;
      setError(
        status === 409
          ? "目录已变化，本批未保存。请关闭后核对最新范围。"
          : status === 404 || status === 405
            ? "网关不支持批量路由，请先升级。"
            : status === 400
              ? "本批已被拒绝，请核对模型和账号。"
              : status === 413
                ? "请求超过 8 KiB，请减少选择。"
                : "无法确认保存结果，请关闭后重新读取目录并核对。",
      );
      setStale(true);
      void client.invalidateQueries({ queryKey: ["model-directory"] });
    } finally {
      saving(false);
      setBusy(false);
    }
  }
  return (
    <Modal
      opened
      onClose={() => {
        if (!busy) close();
      }}
      withCloseButton={!busy}
      closeOnEscape={!busy}
      closeOnClickOutside={false}
      size="lg"
      title={
        preview
          ? "确认路由变更"
          : account
            ? "加入模型 · " + label(account.id)
            : models.length === 1
              ? "编辑路由 · " + models[0].id
              : "批量配置"
      }
    >
      <Stack>
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        {directory.historyCount === null && (
          <Alert color="orange">配置历史不可用，本次无法保留恢复快照。</Alert>
        )}
        {preview ? (
          <>
            {changes.map((c) => (
              <div key={c.model}>
                <Text fw={600} className="wrap-anywhere">
                  {c.model}
                </Text>
                <Text size="sm" className="wrap-anywhere">
                  {names(scopeOf(models.find((m) => m.id === c.model)!))} →{" "}
                  {names(c.routeAccounts)}
                </Text>
                {!routeStatus(c.routeAccounts, accounts, c.model, now)
                  .count && (
                  <Text c="orange" size="sm">
                    调整后暂无可选账号
                  </Text>
                )}
              </div>
            ))}
            <Text size="sm">
              仅影响新请求。自动调度包含未来启用的账号，指定范围不会自动扩大。已有会话不会迁移。
            </Text>
          </>
        ) : (
          <>
            {account && (
              <>
                <Text size="sm" c="dimmed">
                  {counts && !masked
                    ? "按近七天执行次数排序，仅预选有执行记录的模型。可调整选择。"
                    : "没有可用于推荐的完整流量数据，请手动选择模型。"}
                </Text>
                <Checkbox
                  label="全选模型"
                  checked={selected.length === models.length}
                  indeterminate={
                    selected.length > 0 && selected.length < models.length
                  }
                  onChange={(e) =>
                    setSelected(
                      e.currentTarget.checked ? models.map((m) => m.id) : [],
                    )
                  }
                />
                <Checkbox.Group value={selected} onChange={setSelected}>
                  <Stack gap="xs">
                    {models.map((m) => (
                      <Checkbox
                        key={m.id}
                        value={m.id}
                        label={
                          m.id +
                          " · " +
                          (discovery(directory, account, m.id, now)?.[0] ??
                            "未核实")
                        }
                        description={
                          (counts && !masked
                            ? "近七天 " + (counts.get(m.id) ?? 0) + " 次 · "
                            : "") +
                          "目前使用 " +
                          names(scopeOf(m))
                        }
                      />
                    ))}
                  </Stack>
                </Checkbox.Group>
                <Radio.Group value={action} onChange={setAction}>
                  <Stack gap="xs">
                    <Radio value="join" label="加入此账号，保留原有账号" />
                    <Radio
                      value="auto"
                      label="改为自动调度，包含未来启用的账号"
                    />
                  </Stack>
                </Radio.Group>
              </>
            )}
            {!account && models.length > 1 && (
              <Radio.Group value={action} onChange={setAction}>
                <Stack gap="xs">
                  <Radio value="auto" label="全部改为自动调度" />
                  <Radio value="edit" label="统一设置账号范围（替换原范围）" />
                </Stack>
              </Radio.Group>
            )}
            {action === "edit" && (
              <ScopeFields
                value={scope}
                onChange={setScope}
                accounts={accounts}
                model={models.length === 1 ? models[0].id : undefined}
                directory={directory}
                now={now}
              />
            )}
            {oversized && (
              <Alert color="orange">
                本次配置超过 8 KiB，请减少选择。系统不会拆分提交。
              </Alert>
            )}
            {!changes.length && (
              <Text size="sm" c="dimmed">
                尚无变更
              </Text>
            )}
          </>
        )}
        <Group justify="flex-end">
          <Button
            variant="default"
            disabled={busy}
            onClick={() => (preview && !stale ? setPreview(false) : close())}
          >
            {preview && !stale ? "返回修改" : "关闭"}
          </Button>
          <Button
            disabled={invalid || stale}
            loading={busy}
            onClick={() => (preview ? void save() : setPreview(true))}
          >
            {preview ? "确认保存" : "预览变更"}（{changes.length}）
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
