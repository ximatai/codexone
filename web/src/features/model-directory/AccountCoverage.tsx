import { useState } from "react";
import { Alert, Button, Group, Stack, Text } from "@mantine/core";
import { Link } from "react-router";
import { accountName } from "../../shared/account-presentation";
import { PrivateName } from "../../shared/privacy-mask";
import type { Account } from "../account-management/api";
import type { Directory } from "./api";
import { coverage, type Traffic } from "./routing";
import { ScopeResult, type SavedScope } from "./ScopeResult";
import { ScopeEditor, joinEdit, type Edit } from "./ScopeEditor";
import { discoveredImageCapableModels } from "./image-capability";

export function AccountCoverage({
  account,
  directory,
  traffic,
  hideCoverage = false,
}: {
  hideCoverage?: boolean;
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
      {!hideCoverage && c.total > 0 && !traffic.data?.truncated && (
        <Text size="xs" c="dimmed">
          近七天模型覆盖 {c.covered} / {c.total} 次执行（
          {Math.floor((c.covered / c.total) * 100)}%）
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
  const imageCapableModels = discoveredImageCapableModels([
    ...directory.active,
    ...directory.candidates,
  ]).map((model) => model.id);
  return (
    <Stack gap="xs">
      <Text fw={600}>
        <PrivateName>{accountName(account.id, accounts)}</PrivateName>
      </Text>
      <Text size="sm">
        范围内 {models.length} / {directory.active.length} 个模型
        {account.mode === "disabled" ? " · 启用后刷新模型列表" : ""}
      </Text>
      {directory.imageModels.length === 0 && imageCapableModels.length > 0 && (
        <Alert color="violet" title="发现图片能力，但服务尚未配置图片模型">
          {imageCapableModels.join("、")}{" "}
          已声明支持图片工具。请回到“模型与路由”的模型目录，打开在线配置向导，确认图片模型、
          估算费率和并发上限。保存后新请求立即生效。未启用图片能力的 Key 不会自动授权，已选择
          全部图片模型的 Key 会跟随目录变化。
        </Alert>
      )}
      {traffic.message && (
        <Text size="xs" c="dimmed">
          {traffic.message}
        </Text>
      )}
      {saved && (
        <ScopeResult
          close={() => setSaved(undefined)}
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
            variant={account.mode === "disabled" ? "light" : "filled"}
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
            {saved || !excluded.length ? "启用账号" : "保留范围并启用"}
          </Button>
        )}
        <Button
          component={Link}
          to="/models?view=routes"
          state={{ routeAccount: account.id }}
          variant="subtle"
          size="xs"
        >
          查看路由详情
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
