import { Button, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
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
  const options = useQuery({
    queryKey: ["cost-options"],
    queryFn: ({ signal }) => fetchUsageOptions(signal),
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (
      options.error instanceof ManagementError &&
      options.error.status === 401
    )
      owner.invalidate();
  }, [options.error, owner]);
  const offset = options.data?.businessDay?.offsetMinutes ?? 0;
  return (
    <>
      <PageHeader title="费用分析" />
      {options.data ? (
        <SubscriptionComparison
          standalone
          filters={{
            ...defaults(offset),
            offsetMinutes: offset,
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
