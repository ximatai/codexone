import { Alert, Button, Group, Text, CloseButton } from "@mantine/core";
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
  close,
  saved,
  directory,
  accounts,
  traffic,
}: {
  close: () => void;
  saved: SavedScope;
  directory: Directory;
  accounts: Account[];
  traffic: Traffic;
}) {
  if (directory.revision !== saved.revision)
    return (
      <Alert withCloseButton onClose={close}>
        路由已保存，目录修订已变化，请重新核对当前范围。
      </Alert>
    );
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
    <Group role="status" gap="xs" justify="space-between">
      <Group gap="xs">
        <Text size="sm" c="teal" fw={600}>
          已更新 {saved.models.length} 个模型
        </Text>
        {previous &&
          current &&
          current.total > 0 &&
          !traffic.data?.truncated && (
            <Text size="sm">
              近七天模型覆盖率{" "}
              {Math.floor((100 * previous.covered) / previous.total)}% →{" "}
              {Math.floor((100 * current.covered) / current.total)}%
            </Text>
          )}
        <Text size="sm" c={ready.length ? "dimmed" : "orange"}>
          {target ? "预计此账号可参与" : "预计有可选账号"} {ready.length} /{" "}
          {saved.models.length}
        </Text>
      </Group>
      <Group gap={4}>
        {directory.routing && (
          <Button
            size="compact-sm"
            variant="light"
            component={Link}
            to="/models?view=diagnosis"
            state={{ routeAccount: target, simulationModel: saved.models[0] }}
          >
            模拟新请求
          </Button>
        )}
        <CloseButton aria-label="关闭保存结果" onClick={close} />
      </Group>
    </Group>
  );
}
