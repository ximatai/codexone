import {
  clientLabel,
  diagnostic,
  faults,
  outputRate,
  stage,
  sessionChanges,
  suggestion,
  transports,
} from "./diagnosis";
import { serviceTierLabel } from "../../shared/service-tier";
import { PrivateName, usePrivacyMask } from "../../shared/privacy-mask";
import { KeyName } from "../../shared/KeyName";
import {
  accountName,
  type AccountName,
} from "../../shared/account-presentation";
import {
  ActionIcon,
  Button,
  Code,
  Drawer,
  Group,
  Paper,
  Title,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { IconCopy, IconCheck } from "@tabler/icons-react";
import { Link, useInRouterContext } from "react-router";
import { useState } from "react";
import type { UsageReport } from "./api";
import {
  failures,
  modes,
  states,
  outcomes,
  apiAmount,
  metricLabels,
  money,
  localTime,
  timeTitle,
} from "../../shared/presentation";
import {
  rejectedReasoningEffort,
  requestEffortLabel,
  rejectionReason,
  duration,
  number,
} from "./format";
import styles from "./usage.module.css";

const incompleteReasons = {
  max_output_tokens: "达到输出限制",
  max_messages: "达到消息数上限",
  content_filter: "内容过滤",
  steered: "上游按引导指令结束当前响应",
  interrupted: "上游响应已中断",
  unspecified: "原因未说明",
};
const routingReasons: Readonly<Record<string, string>> = {
  bound: "延续已绑定的账号",
  priority: "按主备顺序选择首个可用账号",
  affinity: "优先沿用会话账号",
  only_ready: "仅此账号可用",
  least_active: "在途请求最少",
  balanced: "同等条件下均衡分配",
  model_evidence: "同负载下优先选择模型支持证据更充分的账号",
  quota_fallback: "额度信息不足，按负载均衡分配",
  available_quota: "优先选择仍有额度的账号",
  reset_due: "负载相同，优先选择临近自动使用重置卡的账号",
  quota_progress: "负载相同，按各窗口的额度消耗进度选择账号",
  soonest_reset: "负载相同，优先选择额度最早重置的账号",
};

const routingEvidence: Readonly<Record<string, string>> = {
  account_cooldown: "当时选路受冷却限制。该记录没有保存每个候选账号的状态。",
  model_account_disabled:
    "记录拒绝时，模型固定的账号已停用。请检查模型路由或重新启用该账号。",
  account_authorization_required: "固定账号需要重新授权，请检查订阅账号状态。",
  account_dispatch_unavailable:
    "当时没有可派发的账号。该记录没有保存各候选账号的排除原因。",
  continuation_owner_unavailable:
    "当时无法确认该续接状态所属的账号，未派发请求。",
  continuation_state_unknown:
    "网关找不到已验证的续接来源，未派发请求。请在新对话中继续。",
  continuation_state_expired:
    "续接状态已超过空闲期限，未派发请求。请在新对话中继续。",
  continuation_state_conflict:
    "续接状态与已知来源或请求的强绑定冲突，未派发请求。请在新对话中继续。",
  continuation_account_unavailable:
    "已确认续接所属账号，但当时无法使用该账号。账号恢复后可重试。",
  account_state_changed: "账号状态在准备派发期间发生变化。",
};
export function UsageDetail({
  detail,
  onClose,
  accounts = [],
}: {
  detail: UsageReport["rows"][number] | null;
  onClose: () => void;
  accounts?: readonly AccountName[];
}) {
  const masked = usePrivacyMask();
  const routed = useInRouterContext();
  const principal = detail?.principal;
  const keyLabel =
    detail?.displayName ||
    (principal?.startsWith("legacy-p-") ? "未命名 Key" : principal);
  const reason = detail?.rejectionReason;
  const evidence =
    detail?.kind === "rejected" &&
    detail.rejectionStage === "routing" &&
    reason &&
    Object.hasOwn(routingEvidence, reason)
      ? routingEvidence[reason]
      : undefined;
  return (
    <Drawer
      removeScrollProps={{ removeScrollBar: false }}
      data-ui-overlay={detail ? "true" : undefined}
      opened={!!detail}
      onClose={onClose}
      title={
        <Text component="span" size="xl" fw={700}>
          请求详情
        </Text>
      }
      position="right"
      size="lg"
      closeButtonProps={{ "aria-label": "关闭" }}
    >
      {detail && (
        <Stack>
          <Paper withBorder p="md">
            <Title order={3} size="h5" mb="md">
              基本信息
            </Title>
            <dl className={styles.detailGrid}>
              <dt>客户端</dt>
              <dd>{clientLabel(detail)}</dd>
              <dt>传输方式</dt>
              <dd>
                {detail.transport ? transports[detail.transport] : "未记录"}
                {detail.httpFallback ? " · 已回退到 HTTP" : ""}
              </dd>
              <dt>处理阶段</dt>
              <dd>{stage(detail)}</dd>
              {detail.fault && (
                <>
                  <dt>故障细分</dt>
                  <dd>{faults[detail.fault]}</dd>
                </>
              )}
              {detail.cooldownSeconds != null && (
                <>
                  <dt>上游冷却提示</dt>
                  <dd>{detail.cooldownSeconds} 秒</dd>
                </>
              )}
              <dt>请求 ID</dt>
              <dd>
                <Group gap="xs" wrap="nowrap">
                  <Code className="wrap-anywhere">
                    {detail.requestID ?? detail.id}
                  </Code>
                  <CopyRequestID
                    key={detail.requestID ?? detail.id}
                    value={detail.requestID ?? detail.id}
                  />
                </Group>
              </dd>
              {[
                [
                  "开始时间",
                  <span title={timeTitle(detail.atUnixSeconds)}>
                    {localTime(detail.atUnixSeconds)}
                  </span>,
                ],
                ["Key", <KeyName displayName={keyLabel} />],
                [
                  "账号",
                  detail.accountID ? (
                    <PrivateName>
                      {accountName(detail.accountID, accounts)}
                    </PrivateName>
                  ) : (
                    "未派发"
                  ),
                ],
                ...(detail.kind === "admitted" &&
                detail.routingReason &&
                Object.hasOwn(routingReasons, detail.routingReason)
                  ? [["选路原因", routingReasons[detail.routingReason]]]
                  : []),
                ...(!masked &&
                detail.kind === "admitted" &&
                detail.sessionChange &&
                Object.hasOwn(sessionChanges, detail.sessionChange)
                  ? [["换号原因", sessionChanges[detail.sessionChange]]]
                  : []),
                ["模型", detail.model ?? "未记录"],
                ["模式", modes[detail.mode]],
                [
                  "请求顶层推理强度",
                  detail.kind === "rejected"
                    ? rejectedReasoningEffort(detail.reasoningEffort)
                    : detail.requestMetadataRecorded
                      ? requestEffortLabel(detail.reasoningEffort ?? "默认")
                      : "—",
                ],
                ...(detail.kind === "admitted"
                  ? [
                      [
                        "本轮选中推理强度",
                        detail.selectedReasoningEffort == null
                          ? "未记录"
                          : requestEffortLabel(detail.selectedReasoningEffort),
                      ],
                    ]
                  : []),
                [
                  "请求服务档位",
                  detail.requestMetadataRecorded
                    ? serviceTierLabel(detail.serviceTier ?? "默认")
                    : "—",
                ],
                [
                  "实际服务档位",
                  detail.actualServiceTier == null
                    ? "未确认"
                    : serviceTierLabel(detail.actualServiceTier),
                ],
                ["结果", detail.outcome ? outcomes[detail.outcome] : "未记录"],
                [
                  "用量状态",
                  detail.state ? states[detail.state] : "无执行租约",
                ],
                [
                  "错误",
                  detail.upstreamIncompleteReason
                    ? `上游未完成 · ${incompleteReasons[detail.upstreamIncompleteReason]}`
                    : detail.failure
                      ? (failures[detail.failure] ?? "其他异常")
                      : "无已记录错误",
                ],
                ...(detail.kind === "rejected"
                  ? [
                      ["拒绝子原因", rejectionReason(detail.rejectionReason)],
                      ...(evidence ? [["当时的选路证据", evidence]] : []),
                      [
                        "拒绝阶段",
                        detail.rejectionStage === "routing"
                          ? "账号路由"
                          : detail.rejectionStage === "validation"
                            ? "请求校验"
                            : "未记录",
                      ],
                    ]
                  : []),
              ].map(([label, value]) => (
                <Group key={String(label)} display="contents">
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </Group>
              ))}
            </dl>
            {detail.failure && (
              <Text size="sm" my="xs">
                {suggestion(detail.fault ?? detail.failure)}
              </Text>
            )}
            {!masked &&
              routed &&
              detail.keyID &&
              detail.model &&
              detail.transport !== "images" && (
                <Button
                  component={Link}
                  to="/models?view=diagnosis"
                  state={{
                    diagnose: {
                      keyId: detail.keyID,
                      model: detail.model,
                      past:
                        detail.routingReason &&
                        Object.hasOwn(routingReasons, detail.routingReason)
                          ? routingReasons[detail.routingReason]
                          : detail.rejectionReason
                            ? rejectionReason(detail.rejectionReason)
                            : detail.fault
                              ? faults[detail.fault]
                              : stage(detail),
                    },
                  }}
                  variant="light"
                  size="xs"
                >
                  诊断当前路由
                </Button>
              )}
            {!masked && <CopyDiagnostic row={detail} key={detail.id} />}
            {!masked && (
              <details className={styles.keyIdentifiers} key={detail.keyID}>
                <summary>Key 标识</summary>
                <dl className={styles.detailGrid}>
                  {principal &&
                    principal !== keyLabel &&
                    principal !== detail.keyID && (
                      <>
                        <dt>原始主体</dt>
                        <dd>{principal}</dd>
                      </>
                    )}
                  <dt>Key ID</dt>
                  <dd>{detail.keyID}</dd>
                </dl>
              </details>
            )}
          </Paper>
          <Paper withBorder p="md">
            <Title order={3} size="h5" mb="md">
              性能表现
            </Title>
            <dl className={styles.detailGrid}>
              <dt>排队</dt>
              <dd>{duration(detail.queueMilliseconds)}</dd>
              <dt>账号准备</dt>
              <dd>{duration(detail.preparationMilliseconds)}</dd>
              <dt>上游连接</dt>
              <dd>
                {detail.connectionReused
                  ? "复用已有连接"
                  : detail.connectionReused === false
                    ? "新建 · " + duration(detail.connectMilliseconds)
                    : "未记录"}
              </dd>
              <dt>首事件耗时</dt>
              <dd>{duration(detail.firstEventMilliseconds)}</dd>
              <dt>首 Token 耗时</dt>
              <dd>{duration(detail.firstTokenMilliseconds)}</dd>
              <dt>首段正文耗时</dt>
              <dd>{duration(detail.firstTextMilliseconds)}</dd>
              <dt>总耗时</dt>
              <dd>{duration(detail.totalMilliseconds)}</dd>
              <dt>端到端速率</dt>
              <dd>{rateLabel(outputRate(detail))}</dd>
              <dt>估算生成速率</dt>
              <dd>{rateLabel(outputRate(detail, true))}</dd>
            </dl>
            <Text size="xs" c="dimmed">
              排队、准备与连接为分段观测，可能已计入总耗时。生成速率用输出 Token
              除以首 Token 到结束的时长。首 Token
              计入推理、工具参数等非空增量，首段正文只计输出文字。未观察到的时间显示为不可用。
            </Text>
          </Paper>
          <Paper withBorder p="md">
            <Title order={3} size="h5" mb="md">
              Token 与用量证据
            </Title>
            <Text size="sm">
              用量：
              {detail.completeness === "complete"
                ? "完整"
                : "完整用量不可用，已有数值为下界"}
            </Text>
            {detail.outcome === "succeeded" &&
              detail.completeness !== "complete" && (
                <Text size="sm">响应已完成，用量待核对，无需重新生成。</Text>
              )}
            <Text size="sm">
              账本估算：
              {detail.metrics.priceCompleteness === "unavailable"
                ? "价格不可用"
                : (detail.metrics.priceCompleteness ?? detail.completeness) ===
                    "complete"
                  ? "已配置费率的完整估算"
                  : "部分费用为下界"}
            </Text>
            {detail.svgAuthorModel && (
              <Text size="sm">SVG 作者模型：{detail.svgAuthorModel}</Text>
            )}
            {(detail.usageMissingReasons ?? []).length > 0 && (
              <Text size="sm" c="dimmed">
                {(detail.usageMissingReasons ?? [])
                  .map(
                    (reason) =>
                      (
                        ({
                          svg_input_unavailable: "作者输入计数缺失",
                          svg_output_unavailable: "作者输出计数缺失",
                          svg_usage_ambiguous: "作者计量来源待核对",
                          svg_total_inconsistent: "作者计数总量不一致",
                          svg_price_unavailable: "作者费率未知",
                        }) as Record<string, string>
                      )[reason] ?? "部分计量信息不可用",
                  )
                  .join("；")}
              </Text>
            )}
            <dl className={styles.detailGrid}>
              {Object.entries(metricLabels).map(([key, label]) => (
                <Group key={key} display="contents">
                  <dt>{label}</dt>
                  <dd>
                    {key === "apiPicos"
                      ? apiAmount(detail.metrics.apiPicos)
                      : number(
                          detail.metrics[key as keyof typeof metricLabels],
                          detail.completeness !== "complete",
                        )}
                  </dd>
                </Group>
              ))}
              <dt>账本估算（配置费率）</dt>
              <dd>{`${(detail.metrics.priceCompleteness ?? detail.completeness) !== "complete" && detail.metrics.estimatedMicros != null ? "≥ " : ""}${money(detail.metrics.estimatedMicros)}`}</dd>
            </dl>
          </Paper>
        </Stack>
      )}
    </Drawer>
  );
}

function rateLabel(value: number | null) {
  return value == null ? "不可用" : value + " Token/s";
}
function CopyDiagnostic({ row }: { row: UsageReport["rows"][number] }) {
  const [message, setMessage] = useState("");
  return (
    <Group gap="xs" mt="sm">
      <Button
        size="xs"
        variant="light"
        leftSection={<IconCopy size={14} />}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(diagnostic(row));
            setMessage("诊断信息已复制。");
          } catch {
            setMessage("无法访问剪贴板。");
          }
        }}
      >
        复制脱敏诊断
      </Button>
      <Text size="xs" c="dimmed" aria-live="polite">
        {message || "不含名称、标识、正文或凭证。"}
      </Text>
    </Group>
  );
}

function CopyRequestID({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <Stack gap={2}>
      <Tooltip label={state === "copied" ? "已复制请求 ID" : "复制请求 ID"}>
        <ActionIcon
          variant="subtle"
          aria-label="复制请求 ID"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setState("copied");
            } catch {
              setState("failed");
            }
          }}
        >
          {state === "copied" ? (
            <IconCheck size={17} />
          ) : (
            <IconCopy size={17} />
          )}
        </ActionIcon>
      </Tooltip>
      {state === "copied" && (
        <span className="visually-hidden" role="status">
          已复制请求 ID
        </span>
      )}
      {state === "failed" && (
        <Text size="xs" c="red" role="alert">
          复制失败，请手动选择请求 ID 复制。
        </Text>
      )}
    </Stack>
  );
}
