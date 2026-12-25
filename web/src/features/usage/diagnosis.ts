import { rejectionLabels } from "./format";
import type { UsageRow } from "./api";
import { failures } from "../../shared/presentation";
export const sessionChanges: Readonly<Record<string, string>> = {
  expired: "会话偏好已过期，重新选择账号",
  bound: "续接上下文已绑定到其他账号",
  history: "优先沿用历史对象所属账号",
  history_preferred: "历史对象的账号偏好优先于会话偏好",
  authorization: "原账号授权被拒绝",
  rate_limit: "原账号触发限流，仍在冷却中",
  overload: "原账号过载，仍在退避中",
  concurrency: "原账号已达到并发上限",
  unavailable: "原账号不在本次可用范围内",
};
export const clients: Record<string, string> = {
  cli: "Codex CLI",
  exec: "Codex Exec",
  desktop: "Codex 桌面端",
  vscode: "VS Code",
  sdk: "Codex SDK",
  other_codex: "其他 Codex",
  non_codex: "其他客户端",
};
export const transports: Record<string, string> = {
  http: "HTTP",
  websocket: "WebSocket",
  bridge: "WebSocket 桥接",
  images: "Images",
};
export const faults: Record<string, string> = {
  ...failures,
  quota_exhausted: "额度已耗尽",
  overloaded: "上游过载",
  connection_failed: "上游连接失败",
  model_unavailable: "模型不可用",
};
const advice: Record<string, string> = {
  quota_exhausted:
    "查看账号额度窗口和冷却结束时间。到期后网关会重新评估新请求。",
  rate_limited: "降低并发，等待上游指示的重试时间。普通限流不能证明额度耗尽。",
  overloaded: "稍后再试。暂时过载时，后续请求会按退避节奏重新评估。",
  connection_failed: "核对上游服务、代理配置和本机网络连通性。",
  upstream_unavailable: "查看同一时间其他账号是否也有异常，核对上游状态。",
  authentication_rejected: "去订阅账号核对授权状态，必要时重新授权。",
  model_unavailable:
    "核对模型名和绑定账号。若目录可见但调用失败，请对比原生 Codex 与普通请求的客户端版本，检查 clientFingerprint.version 是否过旧。",
  model_not_allowed: "检查模型是否启用、Key 的模型范围与推理档位。",
  client_cancelled: "请求已中断。先核对用量和终态，再决定是否重新发起。",
  indeterminate: "执行结果仍不确定，请保留账本记录，避免重复执行。",
  deadline_exceeded: "比较首事件与总耗时，核对请求期限和上游响应。",
};
export function suggestion(code: string) {
  return Object.hasOwn(advice, code)
    ? advice[code]
    : "打开请求记录核对阶段、状态和用量证据。";
}
export function clientLabel(row: UsageRow) {
  if (!row.clientKind) return "未记录";
  return [clients[row.clientKind], row.clientVersion].filter(Boolean).join(" ");
}
export function stage(row: UsageRow) {
  if (row.kind === "rejected")
    return row.rejectionStage === "routing"
      ? "账号路由"
      : row.rejectionStage === "validation"
        ? "请求校验"
        : "准入之前";
  if (row.outcome === "succeeded") return "已完成";
  if (row.fault === "connection_failed") return "上游连接";
  if (row.firstEventMilliseconds != null) return "已收到上游事件";
  if (row.dispatchStarted === true) return "已开始派发，未记录首事件";
  if (row.dispatchStarted === false) return "派发之前";
  return row.state === "intent" ? "在途" : "阶段未记录";
}
export function outputRate(row: UsageRow, generation = false) {
  const start = generation ? row.firstTokenMilliseconds : 0;
  const total = row.totalMilliseconds;
  const tokens = row.metrics.outputTokens;
  if (
    row.mode !== "generation" ||
    row.outcome !== "succeeded" ||
    row.completeness !== "complete" ||
    start == null ||
    total == null ||
    total <= start ||
    !tokens ||
    tokens === "0" ||
    row.transport === "images" ||
    Number(row.metrics.images) > 0
  )
    return null;
  return Number(((1000 * Number(tokens)) / (total - start)).toFixed(2));
}
// Explicit allowlist. No request/account/key IDs, display names, model names or free text.
export function diagnostic(row: UsageRow) {
  const safe = (v: string | null | undefined, allow: Record<string, string>) =>
    v && Object.hasOwn(allow, v) ? v : null;
  return JSON.stringify(
    {
      kind: row.kind,
      client: safe(row.clientKind, clients),
      version:
        row.clientVersion &&
        /^\d+(?:\.\d+)+$/.test(row.clientVersion) &&
        row.clientVersion.length <= 32
          ? row.clientVersion
          : null,
      transport: safe(row.transport, transports),
      mode: row.mode,
      stage: stage(row),
      state: row.state,
      outcome: row.outcome,
      fault: safe(row.fault ?? row.failure, faults),
      rejectionReason: safe(row.rejectionReason, rejectionLabels),
      routing:
        row.routingReason &&
        [
          "priority",
          "affinity",
          "bound",
          "only_ready",
          "least_active",
          "balanced",
          "model_evidence",
          "quota_fallback",
          "available_quota",
          "soonest_reset",
          "quota_progress",
          "reset_due",
        ].includes(row.routingReason)
          ? row.routingReason
          : null,
      sessionChange: safe(row.sessionChange, sessionChanges),
      timingMs: {
        queue: row.queueMilliseconds,
        preparation: row.preparationMilliseconds,
        connect: row.connectMilliseconds,
        firstEvent: row.firstEventMilliseconds,
        firstToken: row.firstTokenMilliseconds,
        firstText: row.firstTextMilliseconds,
        total: row.totalMilliseconds,
      },
      connectionReused: row.connectionReused,
      httpFallback: row.httpFallback,
      completeness: row.completeness,
      tokensPerSecond: outputRate(row),
      generationTokensPerSecond: outputRate(row, true),
    },
    null,
    2,
  );
}
