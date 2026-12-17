import { Button, Group, Text } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { ManagementError } from "../../shared/management";
import { usePrivacyMask } from "../../shared/privacy-mask";
import {
  fetchExportPage,
  usageParameters,
  type UsageFilters,
  type UsageRow,
} from "./api";
import { outputRate, stage } from "./diagnosis";
import { utc } from "./format";

const limit = 10_000;
function line(cells: (string | number | boolean | null | undefined)[]) {
  return (
    cells
      .map((cell) => {
        let value = String(cell ?? "");
        // Quote each field and neutralize formula prefixes after spaces, BOMs or controls.
        if (/^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(value))
          value = "'" + value;
        return '"' + value.replaceAll('"', '""') + '"';
      })
      .join(",") + "\r\n"
  );
}
const header = line([
  "时间 UTC",
  "时间 本地",
  "请求 ID",
  "Key 主体",
  "模型",
  "模式",
  "客户端",
  "版本",
  "传输",
  "结果",
  "失败类别",
  "故障细分",
  "阶段",
  "用量状态",
  "用量完整性",
  "输入 Token",
  "缓存 Token",
  "输出 Token",
  "图片数量",
  "图片输入 Token",
  "图片文字输入 Token",
  "图片图像输入 Token",
  "图片输出 Token",
  "SVG 输入 Token",
  "SVG 输出 Token",
  "SVG 推理 Token",
  "账本估算费用 USD 微元",
  "费用完整性",
  "排队 ms",
  "账号准备 ms",
  "连接 ms",
  "复用连接",
  "首事件 ms",
  "首 Token ms",
  "首段正文 ms",
  "总耗时 ms",
  "端到端 Token/s",
  "估算生成 Token/s",
  "API 等值费用（万亿分之一美元）",
]);
export function csvRow(row: UsageRow) {
  const m = row.metrics;
  return line([
    utc(row.atUnixSeconds),
    new Date(row.atUnixSeconds * 1000).toLocaleString("zh-CN", {
      hour12: false,
    }),
    row.requestID,
    row.principal,
    row.model,
    row.mode,
    row.clientKind,
    row.clientVersion,
    row.transport,
    row.outcome,
    row.failure,
    row.fault,
    stage(row),
    row.state,
    row.completeness,
    m.inputTokens,
    m.cachedTokens,
    m.outputTokens,
    m.images,
    m.imageInputTokens,
    m.imageInputTextTokens,
    m.imageInputImageTokens,
    m.imageOutputTokens,
    m.svgInputTokens,
    m.svgOutputTokens,
    m.svgReasoningTokens,
    m.estimatedMicros,
    m.priceCompleteness,
    row.queueMilliseconds,
    row.preparationMilliseconds,
    row.connectMilliseconds,
    row.connectionReused,
    row.firstEventMilliseconds,
    row.firstTokenMilliseconds,
    row.firstTextMilliseconds,
    row.totalMilliseconds,
    outputRate(row),
    outputRate(row, true),
    m.apiPicos,
  ]);
}
export async function collectCsv(
  filters: UsageFilters,
  signal: AbortSignal,
  progress: (count: number) => void,
) {
  const params = usageParameters(filters);
  const window = {
    start: Number(params.get("start")),
    end: Number(params.get("end")),
  };
  const parts = ["\uFEFF", header];
  let cursor: string | null = null;
  let count = 0;
  do {
    signal.throwIfAborted();
    const page = await fetchExportPage({ ...filters, window }, cursor, signal);
    signal.throwIfAborted();
    const batch = page.rows.slice(0, limit - count);
    parts.push(batch.map(csvRow).join(""));
    count += batch.length;
    progress(count);
    cursor = page.nextCursor;
  } while (cursor && count < limit);
  return {
    file: new Blob(parts, { type: "text/csv;charset=utf-8" }),
    count,
    truncated: !!cursor,
    name: "codexone-" + window.start + "-" + window.end + ".csv",
  };
}
export function CsvExport({
  filters,
  onUnauthorized,
}: {
  filters: UsageFilters;
  onUnauthorized: () => void;
}) {
  const masked = usePrivacyMask();
  const ref = useRef<AbortController | null>(null);
  const [count, setCount] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  const identity = JSON.stringify(filters);
  useEffect(() => {
    setStatus("");
    setCount(null);
    return () => {
      ref.current?.abort();
      ref.current = null;
    };
  }, [identity, masked]);
  async function download() {
    if (masked || ref.current) return;
    const controller = new AbortController();
    ref.current = controller;
    setCount(0);
    setStatus("");
    try {
      const result = await collectCsv(filters, controller.signal, setCount);
      if (controller.signal.aborted) return;
      if (!result.count) {
        setStatus("没有可导出的记录。");
        return;
      }
      const link = document.createElement("a");
      link.href = URL.createObjectURL(result.file);
      link.download = result.name;
      try {
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      }
      setStatus(
        result.truncated
          ? "已导出最近 10,000 条。请缩小范围以获取其余记录。"
          : "已导出 " + result.count + " 条记录。",
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ManagementError && error.status === 401)
        onUnauthorized();
      else setStatus("导出未完成。请缩小范围或稍后重试。");
    } finally {
      if (ref.current === controller) {
        setCount(null);
        ref.current = null;
      }
    }
  }
  return (
    <Group gap="xs">
      {count == null ? (
        <Button
          size="xs"
          variant="default"
          leftSection={<IconDownload size={14} />}
          disabled={masked}
          onClick={() => void download()}
        >
          导出 CSV
        </Button>
      ) : (
        <Button
          size="xs"
          variant="light"
          onClick={() => {
            ref.current?.abort();
            ref.current = null;
            setCount(null);
            setStatus("已取消导出。");
          }}
        >
          取消导出
        </Button>
      )}
      <Text size="xs" c="dimmed" role="status">
        {masked
          ? "隐私遮罩已开启，导出已停用。"
          : count !== null
            ? "已读取 " + count.toLocaleString("zh-CN") + " 条"
            : status ||
              "最多 10,000 条，含 Key 主体与请求 ID。导出期间记录可能更新。"}
      </Text>
    </Group>
  );
}
