import { useState } from "react";
import {
  Alert,
  Button,
  CopyButton,
  Group,
  Modal,
  NumberInput,
  Stack,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import { IconCheck, IconCopy, IconPhoto } from "@tabler/icons-react";
import { updateImageConfiguration, type Model } from "./api";
import {
  imageCapabilityConfigText,
  imageCapabilityDraftError,
  type ImageCapabilityDraft,
} from "./image-capability";

export function ImageCapabilityWizard({
  models,
  manual = false,
  opened,
  onClose,
  revision,
  csrf,
  onSaved,
}: {
  models: Model[];
  manual?: boolean;
  opened: boolean;
  onClose: () => void;
  revision?: number;
  csrf?: string;
  onSaved?: () => void;
}) {
  const [draft, setDraft] = useState<ImageCapabilityDraft>({
    model: "gpt-image-2",
    inputUSD: 5,
    outputUSD: 30,
    concurrency: 2,
  });
  const error = imageCapabilityDraftError(draft);
  const text = error ? "" : imageCapabilityConfigText(draft);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  async function save() {
    if (error || !csrf || revision === undefined) return;
    setSaving(true);
    setFailure("");
    try {
      const config = JSON.parse(text) as {
        imageConcurrency: number;
        imageGeneration: { defaultModel: string; models: unknown[] };
      };
      await updateImageConfiguration(
        {
          revision,
          enabled: true,
          defaultModel: config.imageGeneration.defaultModel,
          models: config.imageGeneration.models,
          imageConcurrency: config.imageConcurrency,
        },
        csrf,
      );
      onSaved?.();
      onClose();
    } catch {
      setFailure(
        "图片配置保存失败，请刷新页面后重试。未确认的写入不会自动重试。",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={manual ? "手动配置图片能力" : "配置图片能力向导"}
      size="lg"
    >
      <Stack gap="md">
        <Alert color="violet" icon={<IconPhoto size={16} />}>
          {manual
            ? "上游未返回能力声明，请确认订阅权限。"
            : `已从账号发现 ${models.map((model) => model.id).join("、")} 的图片能力。`}
          在线启用会把图片模型目录写入数据库并立即对新请求生效。未启用图片能力的
          Key 不会自动授权，已选择全部图片模型的 Key 会跟随目录变化。
        </Alert>
        <TextInput
          label="图片模型 ID"
          description="填写上游实际接受的图片模型 ID。"
          value={draft.model}
          onChange={(event) =>
            setDraft({ ...draft, model: event.currentTarget.value })
          }
        />
        <Group grow align="flex-start">
          <NumberInput
            label="输入费率（美元 / 百万单位）"
            min={0}
            max={500}
            decimalScale={6}
            value={draft.inputUSD}
            onChange={(value) => setDraft({ ...draft, inputUSD: value })}
          />
          <NumberInput
            label="输出费率（美元 / 百万单位）"
            min={0}
            max={500}
            decimalScale={6}
            value={draft.outputUSD}
            onChange={(value) => setDraft({ ...draft, outputUSD: value })}
          />
          <NumberInput
            label="图片并发上限"
            min={1}
            max={8}
            value={draft.concurrency}
            onChange={(value) => setDraft({ ...draft, concurrency: value })}
          />
        </Group>
        {error && <Alert color="red">{error}</Alert>}
        {failure && <Alert color="red">{failure}</Alert>}
        <Textarea
          label="待合并的 pool.json 配置片段"
          description="请把这段字段合并到服务的私有账号池配置中，并保留原文件备份。"
          minRows={9}
          autosize
          maxRows={16}
          value={text}
          readOnly
          styles={{ input: { fontFamily: "monospace" } }}
        />
        <Group justify="space-between" align="flex-start">
          <Stack gap={2}>
            <Text size="sm" fw={600}>
              应用步骤
            </Text>
            <Text size="xs" c="dimmed">
              在线启用：确认字段后直接保存到模型目录，无需重启
            </Text>
            <Text size="xs" c="dimmed">
              兼容路径：复制片段，备份并合并 pool.json
            </Text>
            <Text size="xs" c="dimmed">
              兼容路径应用后执行配置检查并重启 gateway
            </Text>
          </Stack>
          <Group>
            {csrf && revision !== undefined && (
              <Button
                onClick={() => void save()}
                loading={saving}
                disabled={!!error}
              >
                在线启用图片能力
              </Button>
            )}
            <CopyButton value={text} timeout={1600}>
              {({ copied, copy }) => (
                <Button
                  variant="light"
                  leftSection={
                    copied ? <IconCheck size={16} /> : <IconCopy size={16} />
                  }
                  onClick={copy}
                  disabled={!!error}
                >
                  {copied ? "已复制" : "复制配置片段"}
                </Button>
              )}
            </CopyButton>
          </Group>
        </Group>
      </Stack>
    </Modal>
  );
}
