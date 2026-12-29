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
import type { Model } from "./api";
import {
  imageCapabilityConfigText,
  imageCapabilityDraftError,
  type ImageCapabilityDraft,
} from "./image-capability";

export function ImageCapabilityWizard({
  models,
  opened,
  onClose,
}: {
  models: Model[];
  opened: boolean;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<ImageCapabilityDraft>({
    model: "gpt-image-2",
    inputUSD: 5,
    outputUSD: 30,
    concurrency: 2,
  });
  const error = imageCapabilityDraftError(draft);
  const text = error ? "" : imageCapabilityConfigText(draft);
  return (
    <Modal opened={opened} onClose={onClose} title="配置图片能力向导" size="lg">
      <Stack gap="md">
        <Alert color="violet" icon={<IconPhoto size={16} />}>
          已从账号发现 {models.map((model) => model.id).join("、")} 的图片能力。
          此向导只生成私有账号池配置，不会直接修改宿主机文件，也不会自动给现有
          Key 授权。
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
              1. 备份并合并 pool.json
            </Text>
            <Text size="xs" c="dimmed">
              2. 执行 compose-install.py run --rm gateway --check-config
            </Text>
            <Text size="xs" c="dimmed">
              3. 重启 gateway 后回到此页刷新模型目录
            </Text>
          </Stack>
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
      </Stack>
    </Modal>
  );
}
