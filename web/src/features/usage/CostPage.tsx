import { Button, SegmentedControl, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { dayStart } from "../../shared/business-day";
import { ManagementError } from "../../shared/management";
import { usePrivacyMask } from "../../shared/privacy-mask";
import { useManagementSession } from "../../shared/session";
import { PageHeader } from "../../shared/ui/PageHeader";
import { defaults, fetchUsageOptions } from "./api";
import { QuotaEfficiency } from "./QuotaEfficiency";
import { SubscriptionComparison } from "./SubscriptionComparison";
import { usageKeyLabels } from "./usageKeyLabels";

export default function CostPage() {
  const masked = usePrivacyMask();
  if (masked) return <Text>隐私模式下已隐藏费用分析。</Text>;
  return <Analysis />;
}
function Analysis() {
  const owner = useManagementSession();
  const [days, setDays] = useState("7");
  const [mode, setMode] = useState<"cycle" | "filtered">("filtered");
  const options = useQuery({
    queryKey: ["cost-options"],
    queryFn: ({ signal }) => fetchUsageOptions(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
  useEffect(() => {
    if (
      options.error instanceof ManagementError &&
      options.error.status === 401
    )
      owner.invalidate();
  }, [options.error, owner]);
  const offset = options.data?.businessDay?.offsetMinutes ?? 0;
  const today = dayStart(Date.now() / 1000, offset);
  return (
    <>
      <PageHeader
        title="费用分析"
        actions={
          mode === "cycle" ? (
            <Button
              size="xs"
              variant="light"
              onClick={() => setMode("filtered")}
            >
              当前续费周期 · 返回{days === "1" ? "今天" : "近 " + days + " 天"}
            </Button>
          ) : (
            <SegmentedControl
              aria-label="分析时段"
              value={days}
              onChange={setDays}
              data={[
                { value: "1", label: "今天" },
                { value: "7", label: "近 7 天" },
                { value: "30", label: "近 30 天" },
              ]}
            />
          )
        }
      />
      {options.data ? (
        <SubscriptionComparison
          standalone={{ mode, setMode }}
          filters={{
            ...defaults(offset),
            offsetMinutes: offset,
            window: {
              start: today - (Number(days) - 1) * 86400,
              end: today + 86400,
            },
          }}
          labels={usageKeyLabels(options.data.keys, options.data)}
          onUnauthorized={owner.invalidate}
        />
      ) : options.isError ? (
        <Button onClick={() => void options.refetch()}>读取失败，重试</Button>
      ) : (
        <Text>正在读取业务时区…</Text>
      )}
      {options.data && <QuotaEfficiency offset={offset} />}
    </>
  );
}
