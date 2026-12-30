import { Alert, Anchor } from "@mantine/core";
import { useEffect, useState } from "react";
import { fetchSystemStatus } from "./api";

const dismissedKey = "codexone.lan-http-risk-dismissed";

export function LANRiskBanner() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(dismissedKey) === "true";
    } catch {
      return false;
    }
  });
  const [lan, setLAN] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetchSystemStatus(controller.signal).then(
      (status) => {
        if (!controller.signal.aborted)
          setLAN(status.transportMode === "lan_http");
      },
      () => {},
    );
    return () => controller.abort();
  }, []);
  if (!lan || dismissed) return null;
  return (
    <Alert
      color="yellow"
      mb="lg"
      aria-label="局域网明文风险"
      withCloseButton
      closeButtonLabel="不再显示"
      onClose={() => {
        setDismissed(true);
        try {
          window.localStorage.setItem(dismissedKey, "true");
        } catch {
          // Keep the dismissal for this render when storage is unavailable.
        }
      }}
    >
      局域网 HTTP 模式：管理员秘密、Key 与请求内容在局域网中明文传输。{" "}
      <Anchor
        href="https://github.com/ximatai/codexone/blob/main/docs/operations/tls-proxy.md#局域网-http-风险"
        target="_blank"
        rel="noreferrer"
      >
        了解风险
      </Anchor>
    </Alert>
  );
}
