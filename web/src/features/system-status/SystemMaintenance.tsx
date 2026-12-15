import {
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Group,
  Paper,
  Skeleton,
  Stack,
  Table,
  Text,
  Title,
} from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { IconCopy, IconRefresh } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router";
import { ManagementError } from "../../shared/management";
import { localTime } from "../../shared/presentation";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { useManagementSession } from "../../shared/session";
import { PageHeader } from "../../shared/ui/PageHeader";
import {
  changeMaintenance,
  checkUpdate,
  fetchMaintenance,
  maintenanceKey,
  pressure,
  pressureLabels,
  systemReport,
  versionComparison,
  type Maintenance,
  type StorageSample,
} from "./maintenance-api";
import { fetchStorage } from "./storage-api";
import styles from "./maintenance.module.css";

function Value({ label, value }: { label: string; value: string | number }) {
  return (
    <div className={styles.value}>
      <Text size="sm" c="dimmed">
        {label}
      </Text>
      <Text size="sm" fw={550}>
        {value}
      </Text>
    </div>
  );
}

function bytes(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return "未知";
  const unit =
    value >= 2 ** 30 ? 3 : value >= 2 ** 20 ? 2 : value >= 1024 ? 1 : 0;
  return (
    (value / 1024 ** unit).toFixed(unit === 0 ? 0 : 1) +
    " " +
    ["B", "KiB", "MiB", "GiB"][unit]
  );
}
function uptime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  return (
    (days ? days + " 天 " : "") +
    (Math.floor(seconds / 3600) % 24) +
    " 小时 " +
    (Math.floor(seconds / 60) % 60) +
    " 分钟"
  );
}

function Release({ status, csrf }: { status: Maintenance; csrf: string }) {
  const check = useMutation({ mutationFn: () => checkUpdate(csrf) });
  return (
    <Paper withBorder component="section" p="lg">
      <Stack>
        <Group justify="space-between">
          <Title order={2} size="h4">
            运行版本
          </Title>
          <Button
            size="xs"
            variant="light"
            loading={check.isPending}
            onClick={() => check.mutate()}
          >
            检查更新
          </Button>
        </Group>
        <Stack gap="xs">
          <Value
            label="CodexOne"
            value={status.version ? "v" + status.version : "未标注版本"}
          />
          <Value
            label="源提交"
            value={status.revision?.slice(0, 12) ?? "未提供"}
          />
          <Value label="数据库结构" value={"v" + status.schemaVersion} />
          <Value label="已运行" value={uptime(status.uptimeSeconds)} />
        </Stack>
        {check.data && (
          <Text size="sm" role="status">
            {versionComparison(status.version, check.data)} ·{" "}
            <Anchor
              target="_blank"
              rel="noreferrer"
              href={
                "https://github.com/ximatai/codexone/releases/tag/" + check.data
              }
            >
              {check.data}
            </Anchor>
          </Text>
        )}
        {check.isError && (
          <Text size="sm" c="red" role="alert">
            {check.error instanceof ManagementError &&
            check.error.status === 429
              ? "请在上次检查一分钟后重试。"
              : "未能确认最新版本，请稍后再试。"}
          </Text>
        )}
        <Text size="xs" c="dimmed">
          点击检查时，网关向 GitHub 查询最新正式版。升级和回退在宿主机执行。
        </Text>
      </Stack>
    </Paper>
  );
}

function Drain({ drain, csrf }: { drain: Maintenance["drain"]; csrf: string }) {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const paused = drain.adminPaused || drain.hostPaused;
  const change = useMutation({
    mutationFn: (enabled: boolean) => changeMaintenance(enabled, csrf),
    onMutate: () => client.cancelQueries({ queryKey: maintenanceKey }),
    onSuccess: async (value) => {
      await client.cancelQueries({ queryKey: maintenanceKey });
      client.setQueryData(maintenanceKey, value);
      setConfirm(false);
    },
    onSettled: () => client.invalidateQueries({ queryKey: maintenanceKey }),
  });
  return (
    <Paper withBorder p="lg" component="section">
      <Stack>
        <Group justify="space-between">
          <Title order={2} size="h4">
            请求排空
          </Title>
          <Badge variant="light" color={paused ? "orange" : "teal"}>
            {paused ? (drain.pending ? "正在排空" : "已排空") : "未暂停"}
          </Badge>
        </Group>
        <Stack gap="xs" aria-live="polite">
          <Value label="等待结束的请求" value={drain.pending} />
          <Value
            label="管理台"
            value={drain.adminPaused ? "已暂停准入" : "未暂停"}
          />
          <Value
            label="宿主机"
            value={drain.hostPaused ? "已暂停准入" : "未暂停"}
          />
        </Stack>
        {drain.hostPaused && (
          <Alert color="orange">
            宿主机正在维护。只有宿主机能解除它发起的暂停。
          </Alert>
        )}
        <Text size="xs" c="dimmed">
          暂停期间已有请求继续完成，管理台保持可用。暂停标记在进程重启时清空。
        </Text>
        {change.isError && (
          <Text size="sm" role="alert" c="red">
            未确认操作结果，请核对最新暂停状态后再试。
          </Text>
        )}
        {drain.adminPaused ? (
          <Button
            w="fit-content"
            variant="light"
            loading={change.isPending}
            onClick={() => change.mutate(false)}
          >
            {drain.hostPaused ? "解除管理台暂停" : "恢复准入"}
          </Button>
        ) : confirm ? (
          <Alert color="orange" title="暂停接收新请求？">
            网关将拒绝新的执行请求，就绪检查会返回 503。请先通知使用中的设备。
            <Group mt="sm">
              <Button
                color="orange"
                size="xs"
                loading={change.isPending}
                onClick={() => change.mutate(true)}
              >
                确认暂停
              </Button>
              <Button
                variant="default"
                size="xs"
                disabled={change.isPending}
                onClick={() => setConfirm(false)}
              >
                取消
              </Button>
            </Group>
          </Alert>
        ) : (
          <Button
            w="fit-content"
            variant="light"
            color="orange"
            loading={change.isPending}
            onClick={() => setConfirm(true)}
          >
            进入维护
          </Button>
        )}
      </Stack>
    </Paper>
  );
}

const failures = {
  directory_unavailable: "备份目录不可用",
  insufficient_space: "空间不足",
  snapshot_failed: "快照保存失败",
  verification_failed: "清单或快照校验失败",
  retention_failed: "旧备份清理失败",
  cancelled: "备份已取消",
};
function Storage({ sample }: { sample: StorageSample }) {
  const backup = sample.backup;
  const state = pressure(sample);
  return (
    <>
      <Paper withBorder component="section" p="lg">
        <Stack>
          <Group justify="space-between">
            <Title order={2} size="h4">
              数据库与存储
            </Title>
            <Badge
              color={state === "normal" ? "teal" : "orange"}
              variant="light"
            >
              {pressureLabels[state]}
            </Badge>
          </Group>
          <Stack gap="xs">
            <Value
              label="核心存储"
              value={
                sample.coreAvailable === true
                  ? "可用"
                  : sample.coreAvailable === false
                    ? "不可用"
                    : "未知"
              }
            />
            <Value label="数据库" value={bytes(sample.databaseBytes)} />
            <Value label="预写日志 WAL" value={bytes(sample.walBytes)} />
            <Value label="应急预留" value={bytes(sample.reserveBytes)} />
            <Value label="卷剩余空间" value={bytes(sample.availableBytes)} />
          </Stack>
          <Anchor component={Link} to="/?storage=details" size="sm">
            查看存储详情
          </Anchor>
        </Stack>
      </Paper>
      <Paper withBorder component="section" p="lg">
        <Stack>
          <Group justify="space-between">
            <Title order={2} size="h4">
              在线备份
            </Title>
            <Badge color={backup?.enabled ? "blue" : "gray"} variant="light">
              {backup ? (backup.enabled ? "已启用" : "未启用") : "未知"}
            </Badge>
          </Group>
          {backup?.enabled ? (
            <>
              <Stack gap="xs">
                <Value
                  label="已保留"
                  value={
                    backup.inventoryAvailable === false
                      ? "未知"
                      : backup.retainedCount + " 份"
                  }
                />
                <Value
                  label="目录占用"
                  value={
                    backup.inventoryAvailable === false
                      ? "未知"
                      : bytes(backup.totalBytes)
                  }
                />
                <Value
                  label="下一次在线备份"
                  value={
                    backup.running
                      ? "正在执行"
                      : backup.nextRunUnixSeconds == null
                        ? "未知"
                        : localTime(backup.nextRunUnixSeconds)
                  }
                />
                <Value
                  label="下次在线备份成功后预计回收"
                  value={bytes(backup.estimatedReclaimBytes)}
                />
                <Value
                  label="最新备份"
                  value={
                    backup.inventoryAvailable === false
                      ? "未知"
                      : backup.lastSuccessUnixSeconds
                        ? localTime(backup.lastSuccessUnixSeconds)
                        : "暂无"
                  }
                />
                <Value
                  label="本次启动后校验"
                  value={
                    backup.lastVerificationSucceeded === undefined
                      ? "尚未校验"
                      : (backup.lastVerificationSucceeded ? "通过" : "失败") +
                        " · " +
                        localTime(backup.lastVerificationUnixSeconds)
                  }
                />
                {backup.lastFailureUnixSeconds != null && (
                  <Value
                    label="最近失败"
                    value={
                      (backup.lastFailure
                        ? failures[backup.lastFailure]
                        : "未知") +
                      " · " +
                      localTime(backup.lastFailureUnixSeconds)
                    }
                  />
                )}
                {backup.lastSkippedUnixSeconds != null && (
                  <Value
                    label="因存储压力跳过"
                    value={localTime(backup.lastSkippedUnixSeconds)}
                  />
                )}
              </Stack>
              {backup.bundles?.length ? (
                <Table.ScrollContainer minWidth={380}>
                  <Table>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>创建时间</Table.Th>
                        <Table.Th>大小</Table.Th>
                        <Table.Th>校验</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {backup.bundles.map((bundle) => (
                        <Table.Tr key={bundle.id}>
                          <Table.Td>
                            {localTime(bundle.createdUnixSeconds)}
                          </Table.Td>
                          <Table.Td>{bytes(bundle.bytes)}</Table.Td>
                          <Table.Td>
                            {bundle.verifiedUnixSeconds == null
                              ? "未知"
                              : "通过 · " +
                                localTime(bundle.verifiedUnixSeconds)}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              ) : (
                <Text size="sm">
                  {backup.bundles
                    ? "暂无已完成的在线备份。"
                    : "在线备份列表未知。"}
                </Text>
              )}
              <Text size="xs" c="dimmed">
                最新备份时间来自清单。校验结果仅记录本次启动后由在线备份任务完整检查的快照。
              </Text>
            </>
          ) : (
            <Text size="sm" c="dimmed">
              请在宿主机核实备份目录和离线副本。
            </Text>
          )}
        </Stack>
      </Paper>
    </>
  );
}

const hostBackupCommands = [
  { action: "列出备份", args: "list" },
  { action: "锁定手工备份", args: "lock 'MANIFEST_SHA256'" },
  { action: "解锁手工备份", args: "unlock 'MANIFEST_SHA256'" },
  {
    action: "删除手工备份",
    args: "delete 'MANIFEST_SHA256' --confirm-delete 'MANIFEST_SHA256'",
  },
];

function OfflineBackups({ masked }: { masked: boolean }) {
  const [feedback, setFeedback] = useState("");

  async function copyCommand(action: string, command: string) {
    if (masked) return;
    try {
      await navigator.clipboard.writeText(command);
      setFeedback(`已复制「${action}」命令`);
    } catch {
      setFeedback("复制失败，可手动选择命令文本。");
    }
  }

  return (
    <Paper withBorder component="section" p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">
          离线备份
        </Title>
        <Value label="宿主保留状态" value="未知" />
        <Value label="下次检查及预计回收" value="未知" />
        <Text size="sm">
          手工备份默认永久保留。锁定后，须先解锁才能显式删除。
        </Text>
        <Text size="sm">
          在宿主机的安装目录先列出备份。核对分类与创建时间，把{" "}
          <Code>MANIFEST_SHA256</Code> 替换为列表第一列的完整 64 位清单
          SHA-256。删除不可撤销，须在命令中两次填写同一个完整 ID。
        </Text>
        {hostBackupCommands.map(({ action, args }) => {
          const command = `python3 backup-retention.py ${args}`;
          return (
            <Stack gap={4} key={action}>
              <Group justify="space-between" gap="xs">
                <Text size="sm" fw={550}>
                  {action}
                </Text>
                <Button
                  size="compact-xs"
                  variant="light"
                  disabled={masked}
                  onClick={() => void copyCommand(action, command)}
                >
                  复制{action}命令
                </Button>
              </Group>
              <Code block>{command}</Code>
            </Stack>
          );
        })}
        {feedback && !masked && (
          <Text size="sm" role="status">
            {feedback}
          </Text>
        )}
      </Stack>
    </Paper>
  );
}

export function SystemMaintenance() {
  const owner = useManagementSession();
  const masked = usePrivacyMask();
  const [copy, setCopy] = useState("");
  const runtime = useQuery({
    queryKey: maintenanceKey,
    queryFn: ({ signal }) => fetchMaintenance(signal),
    refetchInterval: ({ state: { data } }) =>
      data?.drain.adminPaused || data?.drain.hostPaused ? 2000 : 15000,
    refetchOnWindowFocus: true,
  });
  const storage = useQuery({
    queryKey: ["overview", "storage"],
    queryFn: ({ signal }) => fetchStorage(signal),
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
  });
  const status = runtime.isError ? undefined : runtime.data;
  const sample = storage.isError ? undefined : storage.data;
  async function copySummary() {
    if (masked || !status || !sample) return;
    try {
      await navigator.clipboard.writeText(systemReport(status, sample));
      setCopy("已复制脱敏报告");
    } catch {
      setCopy("复制失败，请检查浏览器的剪贴板权限。");
    }
  }
  return (
    <section>
      <PageHeader
        title="系统与维护"
        description="查看本机运行状态，在升级前排空请求。"
        actions={
          <Group gap="xs">
            <Button
              variant="default"
              leftSection={<IconRefresh size={15} />}
              loading={runtime.isFetching || storage.isFetching}
              onClick={() => {
                void runtime.refetch();
                void storage.refetch();
              }}
            >
              刷新
            </Button>
            <Button
              variant="light"
              leftSection={<IconCopy size={15} />}
              disabled={masked || !status || !sample}
              onClick={() => void copySummary()}
            >
              复制脱敏报告
            </Button>
          </Group>
        }
      />
      <Stack>
        {(copy || masked) && (
          <Text size="sm" role="status">
            {masked ? "隐私模式下已禁用复制。" : copy}
          </Text>
        )}
        {(runtime.isError || storage.isError) && (
          <Alert color="orange">
            部分状态读取失败，已隐藏对应数据。请刷新后重试。
          </Alert>
        )}
        <div className={styles.grid}>
          {runtime.isPending && <Skeleton height={260} />}
          {status && owner.session && (
            <>
              <Release status={status} csrf={owner.session.csrf} />
              <Drain drain={status.drain} csrf={owner.session.csrf} />
            </>
          )}
          {storage.isPending && <Skeleton height={260} />}
          {sample && <Storage sample={sample} />}
          <OfflineBackups masked={masked} />
        </div>
        <Text c="dimmed" size="xs">
          脱敏报告仅包含版本、运行时长、准入、存储及备份摘要。复制前请确认这些信息适合分享。
        </Text>
      </Stack>
    </section>
  );
}
