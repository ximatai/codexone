import { useState, type ReactNode } from "react";
import {
  Alert,
  Button,
  Group,
  Paper,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { IconHistory, IconPhoto, IconSearch } from "@tabler/icons-react";
import type { Directory, Model } from "./api";
import { discoveredImageCapableModels } from "./image-capability";
import { ImageCapabilityWizard } from "./ImageCapabilityWizard";
import styles from "./ModelDirectory.module.css";

export function ModelCatalog({
  directory,
  row,
  history,
  busy,
  csrf,
  onImageConfigured,
}: {
  directory: Directory;
  row: (item: Model) => ReactNode;
  history?: () => void;
  busy: boolean;
  csrf?: string;
  onImageConfigured?: () => void;
}) {
  const [search, setSearch] = useState("");
  const [wizardOpen, setWizardOpen] = useState(false);
  const { active, retired, imageModels } = directory;
  const query = search.trim().toLowerCase();
  const matches = (id: string) => id.toLowerCase().includes(query);
  const enabled = active.filter((m) => matches(m.id));
  const images = imageModels.filter(matches);
  const disabled = retired.filter((m) => matches(m.id));
  const imageCapableHosts = discoveredImageCapableModels([
    ...directory.active,
    ...directory.candidates,
  ]);
  const manualImageSetup =
    imageModels.length === 0 &&
    imageCapableHosts.length === 0 &&
    directory.fetchedAt !== null &&
    directory.account !== null;
  const imageSetupAvailable =
    imageModels.length === 0 &&
    (imageCapableHosts.length > 0 || manualImageSetup);
  return (
    <Stack gap="md">
      {imageSetupAvailable && (
        <Alert
          color="violet"
          title={
            manualImageSetup
              ? "未声明图片能力，但可以手动配置"
              : "发现图片能力，但服务尚未配置图片模型"
          }
        >
          {manualImageSetup ? (
            <>
              上游未返回能力声明，请确认订阅权限。服务尚未配置图片模型，确认权限后可以手动填写图片模型、费率和并发上限。
            </>
          ) : (
            <>
              {imageCapableHosts.map((item) => item.id).join("、")}{" "}
              已声明支持图片工具。确认图片模型、估算费率和并发上限后，可以在线写入服务状态。
            </>
          )}{" "}
          未启用图片能力的 Key 不会自动授权，已选择全部图片模型的 Key
          会跟随目录变化。
          <Button
            size="xs"
            variant="light"
            color="violet"
            mt="sm"
            onClick={() => setWizardOpen(true)}
          >
            {manualImageSetup ? "手动配置图片能力" : "打开配置向导"}
          </Button>
        </Alert>
      )}
      <ImageCapabilityWizard
        models={imageCapableHosts}
        manual={manualImageSetup}
        opened={wizardOpen}
        onClose={() => setWizardOpen(false)}
        revision={directory.revision}
        csrf={csrf}
        onSaved={onImageConfigured}
      />
      <Group justify="space-between" gap="xs">
        <Group gap="xs">
          <Title order={2} size="h4">
            已启用
          </Title>
          <Text size="sm" c="dimmed">
            对话 {active.length} · 图片 {imageModels.length}
          </Text>
        </Group>
        <Group gap="xs">
          {(active.length + retired.length + imageModels.length > 8 ||
            search) && (
            <TextInput
              size="sm"
              aria-label="搜索模型"
              placeholder="搜索模型"
              leftSection={<IconSearch size={16} />}
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
            />
          )}
          {history && (
            <Button
              leftSection={<IconHistory size={16} />}
              variant="subtle"
              color="gray"
              disabled={busy}
              onClick={history}
            >
              配置历史
            </Button>
          )}
        </Group>
      </Group>
      {enabled.length > 0 && (
        <Paper withBorder className={styles.list}>
          <div className={styles.head}>
            <span>对话模型</span>
            <span>默认推理</span>
            <span>路由范围</span>
            <span>操作</span>
          </div>
          {enabled.map(row)}
        </Paper>
      )}
      {images.length > 0 && (
        <Paper withBorder className={styles.images}>
          <Group gap="xs">
            <IconPhoto size={18} />
            <Text size="sm" fw={600}>
              图片模型
            </Text>
          </Group>
          <Group gap="md">
            {images.map((id) => (
              <Text key={id} size="sm" fw={600} className={styles.modelID}>
                {id}
              </Text>
            ))}
          </Group>
          <Text size="xs" c="dimmed">
            图片生成与参考图编辑
          </Text>
        </Paper>
      )}
      {!enabled.length && !images.length && (
        <Text size="sm" c="dimmed">
          {query
            ? "没有匹配的已启用模型。"
            : "暂无已启用模型，可在「发现与更新」中添加。"}
        </Text>
      )}
      {disabled.length > 0 && (
        <Stack gap="xs" mt="xs">
          <Title order={2} size="h4">
            已停用 · {disabled.length}
          </Title>
          <Paper withBorder className={styles.list}>
            {disabled.map(row)}
          </Paper>
        </Stack>
      )}
    </Stack>
  );
}
