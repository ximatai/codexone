import { Alert, Button, Group, Stack, Text } from "@mantine/core";
import { Link } from "react-router";
import { available } from "../account-management/pool";
import type { Account } from "../account-management/api";
import { routeStatus, scopeOf } from "./AvailabilityMatrix";
import type { Directory } from "./api";
import { coverage, type Traffic } from "./routing";

export type SavedScope = {
  before: Directory;
  revision: number;
  models: string[];
  accountId?: string;
};

export function ScopeResult({
  saved,
  directory,
  accounts,
  traffic,
}: {
  saved: SavedScope;
  directory: Directory;
  accounts: Account[];
  traffic: Traffic;
}) {
  if (directory.revision !== saved.revision)
    return <Alert>路由已保存，目录修订已变化，请重新核对当前范围。</Alert>;
  const target = saved.accountId;
  const pool = accounts.filter(
    (a) => (!target || a.id === target) && available(a),
  );
  const now = Date.now() / 1000;
  const ready = directory.active.filter(
    (m) =>
      saved.models.includes(m.id) &&
      routeStatus(scopeOf(m), pool, m.id, now).count > 0,
  );
  const previous = target && coverage(saved.before, target, traffic);
  const current = target && coverage(directory, target, traffic);
  return (
    <Alert color="teal" role="status">
      <Stack gap={4}>
        <Text fw={600}>
          已更新 {saved.models.length} 个模型的路由。已有会话仍使用原账号。
        </Text>
        {previous &&
          current &&
          current.total > 0 &&
          !traffic.data?.truncated && (
            <Text size="sm">
              近七天模型覆盖率{" "}
              {Math.floor((100 * previous.covered) / previous.total)}% →{" "}
              {Math.floor((100 * current.covered) / current.total)}
              %（按同一批历史执行计算）
            </Text>
          )}
        <Text size="sm">
          按当前账号状态估算，{target ? "此账号可参与" : "有可选账号的模型"}{" "}
          {ready.length} / {saved.models.length}。实际分流还取决于 Key
          权限、调度策略和会话绑定。
        </Text>
        {current &&
          current.requests !== undefined &&
          !traffic.data?.truncated && (
            <Text size="sm">
              此账号近七天实际执行 {current.requests} 次，含变更前记录。
            </Text>
          )}
        <Group gap="xs">
          {directory.routing && (
            <Button
              size="xs"
              component={Link}
              to="/models?view=diagnosis"
              state={{ routeAccount: target, simulationModel: saved.models[0] }}
            >
              模拟新请求
            </Button>
          )}
          <Button
            size="xs"
            variant="subtle"
            component={Link}
            to="/models?view=routes"
            state={{ routeAccount: target }}
          >
            查看路由详情
          </Button>
        </Group>
      </Stack>
    </Alert>
  );
}
