import { Button } from "@mantine/core";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-react";
import { useId, useState, useRef } from "react";
import { EarlyCapacityRelease } from "./EarlyCapacityRelease";
import { PageHeader } from "../../shared/ui/PageHeader";
import { useNavigationType, useSearchParams } from "react-router";
import { useManagementSession } from "../../shared/session";
import {
  UsageOverview,
  usageNavigationKey,
  views,
  type UsageView,
} from "./UsageOverview";
import { defaults, type UsageFilters } from "./api";
import type { UsageNavigation } from "./UsageOverview";
import { readPage } from "../../shared/view-memory";
export function UsagePage() {
  const [releaseOpen, setReleaseOpen] = useState(false);
  const releasePanelID = useId();
  const ReleaseChevron = releaseOpen ? IconChevronUp : IconChevronDown;
  const restoreView = useNavigationType() === "POP";
  const [params, setParams] = useSearchParams();
  const requested = params.get("view") ?? "usage";
  const view: UsageView = Object.hasOwn(views, requested)
    ? (requested as UsageView)
    : "usage";
  const currentView = useRef(view);
  currentView.current = view;
  function applyView(next: URLSearchParams) {
    if (currentView.current === "usage") next.delete("view");
    else next.set("view", currentView.current);
  }
  const owner = useManagementSession();
  const filters: UsageFilters = { ...defaults(), start: "", end: "" };
  for (const key of [
    "start",
    "end",
    "key",
    "model",
    "client",
    "clientVersion",
    "account",
    "transport",
    "fault",
    "reasoningEffort",
    "outcome",
    "mode",
    "failure",
    "state",
  ] as const) {
    if (params.has(key)) filters[key] = params.get(key)!;
  }
  if (params.get("range") === "24h") filters.range = "24h";
  if (params.get("rejectedOnly") === "true") {
    filters.rejectedOnly = true;
    filters.rejectionGroup = params.get("rejectionGroup") || undefined;
  }
  filters.failedOnly = params.get("failedOnly") === "true";
  // The URL contains filters/page only; cursor history belongs to this session owner.
  function applied(value: UsageFilters, navigation?: UsageNavigation) {
    const next = new URLSearchParams();
    for (const [name, field] of Object.entries(value))
      if (field !== "" && field !== false && field !== undefined)
        next.set(name, String(field));
    next.delete("window");
    next.delete("offsetMinutes");
    if (navigation) {
      next.set("page", String(navigation.page + 1));
      owner.views.set(usageNavigationKey(value, navigation.page), navigation);
    }
    applyView(next);
    if (next.toString() !== params.toString())
      setParams(next, { replace: true });
  }
  return (
    <section>
      <PageHeader
        title="用量与诊断"
        actions={
          <Button
            type="button"
            variant="subtle"
            size="xs"
            rightSection={<ReleaseChevron size={14} aria-hidden="true" />}
            aria-expanded={releaseOpen}
            aria-controls={releasePanelID}
            onClick={() => setReleaseOpen((open) => !open)}
          >
            未结执行
          </Button>
        }
      />
      <EarlyCapacityRelease open={releaseOpen} id={releasePanelID} />
      <UsageOverview
        view={view}
        onView={(v) => {
          currentView.current = v;
          const next = new URLSearchParams(params);
          applyView(next);
          setParams(next, { replace: true });
        }}
        initialFilters={filters}
        requestedPage={readPage(params.get("page"), 2201) - 1}
        navigationStore={owner.views}
        restoreView={restoreView}
        selection={null}
        paused={false}
        onUnauthorized={owner.invalidate}
        onApplied={applied}
      />
    </section>
  );
}
