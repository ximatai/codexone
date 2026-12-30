import { ContinuousValue } from "../../shared/ui/ContinuousValue";
import { useEffect, useState, type ReactNode } from "react";
import styles from "./accounts.module.css";
import { Progress, Stack, Text, Tooltip } from "@mantine/core";
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconClock,
} from "@tabler/icons-react";
import type { QuotaWindow } from "./observation-api";
import { resetIn, timeTitle } from "../../shared/presentation";
export function QuotaWindowBar({
  title,
  value,
  showUsed = false,
  trend,
}: {
  title: string;
  value: QuotaWindow | null;
  showUsed?: boolean;
  trend?: {
    expanded: boolean;
    controls: string;
    toggle: () => void;
    stale: boolean;
    details: ReactNode;
  };
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const duration = value?.durationSeconds;
  const reset = value?.resetsAtUnixSeconds;
  const secondsLeft = reset == null ? null : reset - now / 1000;
  const pace =
    showUsed &&
    duration != null &&
    duration > 0 &&
    secondsLeft != null &&
    secondsLeft > 0 &&
    secondsLeft <= duration
      ? 100 * (1 - secondsLeft / duration)
      : null;
  const resetTime =
    reset == null
      ? null
      : new Intl.DateTimeFormat("zh-CN", {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(reset * 1000);
  const countdown = resetIn(reset ?? null, now);
  const decimalCountdown =
    showUsed && secondsLeft != null && Math.ceil(secondsLeft / 60) >= 24 * 60
      ? `${(secondsLeft / 86_400).toFixed(2)} 天后重置`
      : null;
  const remaining =
    value?.usedPercent == null ? null : Math.max(0, 100 - value.usedPercent);
  const displayPercent = (percent: number) => Math.round(percent);
  const track = remaining !== null && (
    <div className={styles.quotaTrack}>
      <Progress
        aria-label={`${title}${showUsed ? "已用" : "剩余"}比例`}
        value={showUsed ? 100 - remaining : remaining}
        size={showUsed ? 6 : undefined}
        color={remaining > 30 ? "green" : remaining > 10 ? "yellow" : "red"}
      />
      {pace != null && (
        <svg
          className={styles.quotaPaceMarker}
          viewBox="0 0 100 12"
          preserveAspectRatio="none"
          role="img"
          aria-label={`参考进度 ${pace.toFixed(1)}%`}
        >
          <title>{`参考进度 ${pace.toFixed(1)}%`}</title>
          <line
            x1={pace}
            x2={pace}
            y1="0"
            y2="12"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}
    </div>
  );
  const usage = (
    <ContinuousValue
      text={
        remaining === null
          ? "比例未提供"
          : showUsed
            ? `已用 ${displayPercent(value?.usedPercent ?? 0)}%`
            : `剩余 ${displayPercent(remaining ?? 0)}%`
      }
    />
  );
  const deviation =
    pace !== null && remaining !== null ? 100 - remaining - pace : null;
  const deviationAmount =
    deviation == null ? "" : Math.abs(deviation).toFixed(1);
  const deviationLabel =
    deviation == null
      ? ""
      : `比参考进度${deviation > 0 ? "超前" : "滞后"} ${deviationAmount} 个百分点`;
  const DeviationIcon =
    deviation != null && deviation > 0 ? IconArrowUp : IconArrowDown;
  const resetDetails =
    showUsed && resetTime ? (
      <div className={styles.quotaReset} title={timeTitle(reset)}>
        <Text size="xs" c="dimmed">
          {decimalCountdown ??
            (secondsLeft != null && secondsLeft > 0
              ? countdown.replaceAll(" ", "").replace("后重置", "后")
              : "等待刷新")}
        </Text>
        <Text size="xs" c="dimmed">
          {resetTime} 重置
        </Text>
      </div>
    ) : (
      <Text size="xs" c="dimmed" title={timeTitle(reset)}>
        {countdown}
      </Text>
    );
  if (!showUsed)
    return (
      <Stack gap={3} mb="xs" className={styles.quotaWindow}>
        <Text size="xs">{title}</Text>
        <Text size="xl" fw={700}>
          {usage}
        </Text>
        {track}
        {resetDetails}
      </Stack>
    );

  return (
    <div className={styles.overviewQuotaWindow}>
      <div className={styles.quotaSummary}>
        <div className={styles.quotaMetrics}>
          <Text size="sm" fw={600}>
            {title.replace(/额度$/, "")}
          </Text>
          {trend && (
            <Text className={styles.quotaCountdown} title={timeTitle(reset)}>
              <IconClock size={14} stroke={1.7} aria-hidden="true" />
              {decimalCountdown ?? countdown}
            </Text>
          )}
        </div>
        <div className={styles.quotaMetrics}>
          <Text>{usage}</Text>
          {trend && remaining !== null && (
            <Text>剩余 {displayPercent(remaining)}%</Text>
          )}
        </div>
        {track}
        {trend && remaining !== null ? (
          <div className={styles.quotaMetrics}>
            {!trend.stale &&
              pace !== null &&
              deviation !== null &&
              Math.abs(deviation) >= 0.05 && (
                <Tooltip
                  label={`${deviationLabel} · 参考进度 ${pace.toFixed(1)}%`}
                  events={{ hover: true, focus: true, touch: true }}
                >
                  <Text
                    component="span"
                    size="xs"
                    c="dimmed"
                    className={styles.quotaDeviation}
                    role="img"
                    aria-label={deviationLabel}
                    tabIndex={0}
                  >
                    进度偏差{" "}
                    <DeviationIcon size={13} stroke={1.75} aria-hidden="true" />
                    {deviationAmount}
                  </Text>
                </Tooltip>
              )}
            <button
              type="button"
              className={styles.quotaTrendTrigger}
              aria-label={`${trend.expanded ? "收起" : "查看"}${title}趋势`}
              aria-expanded={trend.expanded}
              aria-controls={trend.controls}
              title={`剩余 ${displayPercent(remaining)}%`}
              onClick={trend.toggle}
            >
              <span aria-hidden="true">
                趋势
                <IconChevronDown size={14} stroke={1.75} />
              </span>
            </button>
          </div>
        ) : (
          resetDetails
        )}
      </div>
      {trend?.details}
    </div>
  );
}
