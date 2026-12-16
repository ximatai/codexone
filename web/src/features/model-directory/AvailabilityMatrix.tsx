import { Accordion, Badge, Paper, Table, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import { accountName } from "../../shared/account-presentation";
import { PrivateName } from "../../shared/privacy-mask";
import { localTime } from "../../shared/presentation";
import type { Account } from "../account-management/api";
import type { Directory } from "./api";
import { accountBlock } from "../account-management/pool";

type Props = { directory: Directory; accounts: Account[] };
export function discovery(
  directory: Directory,
  account: Account,
  model: string,
  now: number,
) {
  const observation = directory.observations?.[account.id];
  if (
    !directory.imageModels.includes(model) &&
    observation &&
    observation.revision === account.revision &&
    now >= observation.observedAt &&
    now - observation.observedAt < (directory.observationTtlSeconds ?? 900)
  ) {
    return observation.models.includes(model)
      ? (["已发现", "teal"] as const)
      : (["未列出", "yellow"] as const);
  }
  return null;
}

export function availability(
  directory: Directory,
  account: Account,
  model: string,
  now: number,
) {
  const pin = directory.active.find((entry) => entry.id === model)?.account;
  if (pin && pin !== account.id) return ["固定至其他账号", "gray"] as const;
  const block = accountBlock(account);
  if (block) return [block, "gray"] as const;
  const cooldown = account.observability?.health.cooldowns?.find(
    (item) => item.model === model && item.untilUnixSeconds > now,
  );
  if (cooldown)
    return [
      (cooldown.failure === "rate_limited"
        ? "限流冷却至 "
        : cooldown.failure === "upstream_unavailable"
          ? "上游退避至 "
          : "冷却至 ") + localTime(cooldown.untilUnixSeconds),
      "orange",
    ] as const;
  const found = discovery(directory, account, model, now);
  if (found) return found;
  return [pin ? "固定至此 · 未核实" : "目录允许 · 未核实", "blue"] as const;
}
export function MatrixTable({ directory, accounts }: Props) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 15000);
    return () => clearInterval(timer);
  }, []);
  const models = [
    ...directory.active.map((entry) => entry.id),
    ...directory.imageModels,
  ];
  return (
    <>
      <Text size="xs" c="dimmed" mb="sm">
        针对新请求。刷新候选后，模型发现结果在当前账号修订下保留{" "}
        {(directory.observationTtlSeconds ?? 900) / 60}{" "}
        分钟。未列出可能只是上游未展示，未核实表示没有新鲜的发现记录。实际准入仍受
        Key、容量、授权与上游限制。
      </Text>
      <Table.ScrollContainer
        minWidth={Math.max(560, 160 * (1 + models.length))}
        maxHeight={420}
      >
        <Table highlightOnHover stickyHeader withColumnBorders>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>账号</Table.Th>
              {models.map((name) => (
                <Table.Th
                  key={name}
                  maw={235}
                  style={{ overflowWrap: "anywhere" }}
                >
                  {name}
                </Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {accounts.map((account) => (
              <Table.Tr key={account.id}>
                <Table.Th
                  scope="row"
                  maw={200}
                  style={{
                    overflowWrap: "anywhere",
                    position: "sticky",
                    left: 0,
                    background: "var(--mantine-color-body)",
                  }}
                >
                  <PrivateName>{accountName(account.id, accounts)}</PrivateName>
                </Table.Th>
                {models.map((model) => {
                  const [label, color] = availability(
                    directory,
                    account,
                    model,
                    now,
                  );
                  return (
                    <Table.Td key={model}>
                      <Badge color={color} variant="light" tt="none" maw="none">
                        {label}
                      </Badge>
                    </Table.Td>
                  );
                })}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </>
  );
}

export function AvailabilityMatrix(props: Props) {
  return (
    <Paper withBorder>
      <Accordion keepMounted={false}>
        <Accordion.Item value="matrix" bd={0}>
          <Accordion.Control>
            模型可用性矩阵 · {props.accounts.length} 个账号
          </Accordion.Control>
          <Accordion.Panel>
            <MatrixTable {...props} />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </Paper>
  );
}
