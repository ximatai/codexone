import { useState } from "react";
import { Button, Group, Stack, Text } from "@mantine/core";
import { Link } from "react-router";
import { accountName } from "../../shared/account-presentation";
import { PrivateName } from "../../shared/privacy-mask";
import type { Account } from "../account-management/api";
import type { Directory } from "./api";
import { coverage, type Traffic } from "./routing";
import { ScopeResult, type SavedScope } from "./ScopeResult";
import { ScopeEditor, joinEdit, type Edit } from "./ScopeEditor";
import { discovery } from "./AvailabilityMatrix";

export function AccountCoverage({
  account,
  directory,
  traffic,
}: {
  account: Account;
  directory: Directory;
  traffic: Traffic;
}) {
  const c = coverage(directory, account.id, traffic);
  const total = traffic.data?.overall.requests;
  const share =
    total && c.requests !== undefined && !traffic.data?.truncated
      ? c.requests / total
      : undefined;
  return (
    <Stack gap={4}>
      <Text size="sm">
        范围内 {c.models.length} / {directory.active.length} 个对话模型
        {c.requests !== undefined &&
          (traffic.data?.truncated ? " · 样本内执行 " : " · 近七天执行 ") +
            c.requests +
            " 次"}
        {share !== undefined && " · 占比 " + (share * 100).toFixed(1) + "%"}
      </Text>
      {c.total > 0 && !traffic.data?.truncated && (
        <Text size="xs" c="dimmed">
          按当前范围覆盖近七天已启用对话模型的 {c.covered} / {c.total} 次执行（
          {Math.floor((c.covered / c.total) * 100)}%），不代表实际分流比例。
        </Text>
      )}
      {c.missed.length > 0 && (
        <Text size="sm" c="orange" className="wrap-anywhere">
          近期使用的 {c.missed.length} 个模型未包含此账号，涉及{" "}
          {c.total - c.covered} 次执行。
        </Text>
      )}
      {traffic.message && (
        <Text size="xs" c="dimmed">
          {traffic.message}
        </Text>
      )}
    </Stack>
  );
}

export function RouteReview({
  account,
  accounts,
  directory,
  traffic,
  blocked,
  enable,
}: {
  account: Account;
  accounts: Account[];
  directory: Directory;
  traffic: Traffic;
  blocked: boolean;
  enable: () => void;
}) {
  const [edit, setEdit] = useState<Edit | null>(null);
  const [saved, setSaved] = useState<SavedScope>();
  const [saving, setSaving] = useState(false);
  const { excluded, models } = coverage(directory, account.id, traffic);
  const now = Date.now() / 1000;
  const confirmed = models.filter(
    (m) => discovery(directory, account, m.id, now)?.[0] === "已发现",
  );
  return (
    <Stack gap="xs">
      <Text fw={600}>
        <PrivateName>{accountName(account.id, accounts)}</PrivateName>
      </Text>
      <AccountCoverage
        account={account}
        directory={directory}
        traffic={traffic}
      />
      <Text size="sm">
        账号模型列表已列出 {confirmed.length} 个范围内模型。
        {excluded.length
          ? "另有 " + excluded.length + " 个模型限制了账号范围。"
          : "所有对话模型范围均包含此账号。"}
        {account.mode === "disabled"
          ? "启用后将刷新一次模型列表。刷新失败不影响启用结果。"
          : ""}
      </Text>
      {saved && (
        <ScopeResult
          saved={saved}
          directory={directory}
          accounts={accounts}
          traffic={traffic}
        />
      )}
      <Group gap="xs">
        {excluded.length > 0 && (
          <Button
            disabled={blocked || saving}
            size="xs"
            onClick={() =>
              setEdit(joinEdit(directory, excluded, account, traffic))
            }
          >
            选择要加入的模型
          </Button>
        )}
        {account.mode === "disabled" && (
          <Button
            size="xs"
            disabled={blocked || saving || account.authorization !== "ready"}
            onClick={enable}
          >
            {saved ? "启用账号" : "保留范围并启用"}
          </Button>
        )}
        <Button
          component={Link}
          to="/models?view=routes"
          state={{ routeAccount: account.id }}
          variant="subtle"
          size="xs"
        >
          检查全部路由
        </Button>
      </Group>
      {edit && (
        <ScopeEditor
          edit={edit}
          accounts={accounts}
          close={() => setEdit(null)}
          saving={setSaving}
          done={(result) => {
            setEdit(null);
            setSaved(result);
          }}
        />
      )}
    </Stack>
  );
}
