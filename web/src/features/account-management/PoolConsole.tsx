import { useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Group,
  Modal,
  Paper,
  Stack,
  Table,
  Text,
  Title,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { accountName } from "../../shared/account-presentation";
import { PrivateName } from "../../shared/privacy-mask";
import { localTime, resetIn } from "../../shared/presentation";
import { fetchDirectory } from "../model-directory/api";
import { MatrixTable } from "../model-directory/AvailabilityMatrix";
import { RouteSettings, RouteSimulation } from "./RouteSettings";
import type { Account } from "./api";
import { available, recoveryEvents } from "./pool";

const panels = {
  policy: "路由策略",
  simulate: "路由模拟",
  timeline: "额度恢复时间线",
  matrix: "模型可用性矩阵",
} as const;
type Panel = keyof typeof panels;
export function PoolConsole({
  accounts,
  blocked,
}: {
  accounts: Account[];
  blocked: boolean;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [saving, setSaving] = useState(false);
  const directory = useQuery({
    queryKey: ["model-directory"],
    queryFn: ({ signal }) => fetchDirectory(signal),
    enabled: panel !== null && panel !== "timeline",
    refetchOnWindowFocus: false,
    retry: false,
  });
  const events = recoveryEvents(accounts, Date.now() / 1000);
  const next = events.find((event) => !event.stale && !event.blocked);
  const ready = accounts.filter(available).length;
  const cooling = accounts.filter(
    (a) => a.observability?.health.cooldownCount,
  ).length;
  const data = directory.data;
  return (
    <Paper withBorder p="md" mb="md">
      <Stack gap="xs">
        <Group justify="space-between">
          <Group gap="sm">
            <Title order={2} size="h4">
              账号池
            </Title>
            <Badge variant="light" color={ready ? "teal" : "orange"} tt="none">
              预计可用 {ready} / {accounts.length}
            </Badge>
            {cooling > 0 && (
              <Badge variant="light" color="orange">
                {cooling} 个账号有模型冷却
              </Badge>
            )}
          </Group>
          <Group gap={6}>
            {(Object.keys(panels) as Panel[]).map((name) => (
              <Button
                size="xs"
                variant={name === "policy" ? "light" : "default"}
                disabled={blocked}
                key={name}
                onClick={() => setPanel(name)}
              >
                {panels[name]}
              </Button>
            ))}
          </Group>
        </Group>
        <Text size="xs" c="dimmed">
          按本地状态和新鲜额度估算，具体可用性随模型和 Key 变化。
          {next && (
            <>
              {" "}
              下一项变动 ·{" "}
              <PrivateName>{accountName(next.id, accounts)}</PrivateName> ·{" "}
              {next.label} · {localTime(next.at)}
            </>
          )}
        </Text>
      </Stack>
      <Modal
        opened={panel !== null}
        onClose={() => {
          if (!saving) setPanel(null);
        }}
        closeOnClickOutside={!saving}
        closeOnEscape={!saving}
        withCloseButton={!saving}
        size="xl"
        title={panel && panels[panel]}
        centered
      >
        {panel === "timeline" ? (
          <Stack>
            <Text size="sm" c="dimmed">
              按预计时间排序。窗口重置后是否恢复可用取决于其他额度、授权和上游状态。标为过期的观测只供参考。
            </Text>
            {events.length === 0 ? (
              <Text size="sm">暂无未来窗口或冷却记录。</Text>
            ) : (
              <Table.ScrollContainer minWidth={610} maxHeight={460}>
                <Table stickyHeader verticalSpacing="sm">
                  <Table.Thead>
                    <Table.Tr>
                      {["预计时间", "账号", "事件", "已用", "状态"].map((v) => (
                        <Table.Th key={v}>{v}</Table.Th>
                      ))}
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {events.map((e, i) => (
                      <Table.Tr key={i}>
                        <Table.Td>
                          {localTime(e.at)}
                          <Text size="xs" c="dimmed">
                            {resetIn(e.at)}
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          <PrivateName>
                            {accountName(e.id, accounts)}
                          </PrivateName>
                        </Table.Td>
                        <Table.Td>{e.label}</Table.Td>
                        <Table.Td>
                          {e.used == null ? "—" : e.used + "%"}
                        </Table.Td>
                        <Table.Td>
                          {[e.stale ? "观测过期" : "", e.blocked]
                            .filter(Boolean)
                            .join(" · ") || "已记录"}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            )}
          </Stack>
        ) : directory.isError ? (
          <Alert color="red">
            无法读取模型目录。
            <Button
              variant="subtle"
              size="xs"
              onClick={() => void directory.refetch()}
            >
              重新读取
            </Button>
          </Alert>
        ) : !data || directory.isFetching ? (
          <Text size="sm">正在读取模型与策略…</Text>
        ) : panel === "matrix" ? (
          <Stack>
            <MatrixTable accounts={accounts} directory={data} />
            <Button component={Link} to="/models?view=routes" variant="light">
              配置模型路由
            </Button>
            <Button component={Link} to="/models" variant="subtle">
              前往模型目录刷新发现结果
            </Button>
          </Stack>
        ) : !data.routing ? (
          <Text>当前网关未提供动态调度策略。</Text>
        ) : panel === "policy" ? (
          <RouteSettings
            key={data.revision}
            directory={data}
            accounts={accounts}
            setSaving={setSaving}
            close={() => setPanel(null)}
          />
        ) : panel === "simulate" ? (
          <RouteSimulation
            directory={data}
            accounts={accounts}
            key={data.revision}
          />
        ) : null}
      </Modal>
    </Paper>
  );
}
