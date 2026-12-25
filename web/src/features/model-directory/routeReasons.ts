import type { Preview } from "./api";
import { quotaWindowLabel } from "../account-management/quota";

export function quotaProgressLabel(
  windows: NonNullable<Preview["quotaProgress"]>,
) {
  return windows
    .map(({ durationSeconds, deviation }) => {
      const label = quotaWindowLabel(
        durationSeconds,
        durationSeconds + " 秒额度",
      );
      if (deviation === 0) return label + "与时间进度一致";
      return (
        label +
        (deviation < 0 ? "滞后 " : "超前 ") +
        Math.abs(deviation).toFixed(1) +
        " 个百分点"
      );
    })
    .join(" · ");
}

export const routeReasons: Record<string, string> = {
  disabled: "已停用",
  draining: "仅续接已有会话",
  authorization: "授权未就绪或需重新授权",
  catalog: "模型绑定至其他账号或档位限制",
  rate_limited: "限流冷却中",
  pacing: "上游退避中",
  capacity: "账号并发已满",
  selected: "预计选中",
  ready: "可用，本次排序靠后",
  priority: "命中主备顺序",
  only_ready: "仅此账号可用",
  balanced: "同等负载下均衡分配",
  least_active: "在途最少",
  available_quota: "优先使用仍有额度的账号",
  reset_due: "临近自动使用重置卡，优先选择该账号",
  quota_progress: "按额度进度优先选择",
  soonest_reset: "额度最早重置",
  model_evidence: "同负载下优先选择模型支持证据更充分的账号",
  quota_fallback: "额度证据不足，已按负载均衡",
  unavailable: "当前暂无就绪账号",
  key_denied: "Key 不可用，或不允许此模型、能力或档位",
  key_limit: "Key 已达到并发或 Token 限制",
  key_expired: "Key 已过期",
  maintenance: "暂停准入",
  storage_pressure: "存储空间不足",
  effort_unavailable: "模型未启用此推理档位",
  effort_required: "此模型要求明确传入推理档位",
  vision_unavailable: "目录未启用视觉输入",
};
