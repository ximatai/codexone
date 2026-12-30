import { HeaderSlot } from "../shared/header-slot";
import { AttentionNavigation } from "../shared/attention-navigation";
import styles from "./Workspace.module.css";
import {
  ActionIcon,
  Burger,
  Drawer,
  Group,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconBrandGithub,
  IconLayoutDashboard,
  IconUsers,
  IconKey,
  IconStack2,
  IconSettings,
  IconChartBar,
  IconCoins,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
} from "@tabler/icons-react";
import { NavLink, useLocation } from "react-router";
import { useEffect, useState, type ReactNode } from "react";
import { fetchSession } from "../shared/management";
import {
  checkUpdate,
  fetchMaintenance,
  versionComparison,
} from "../features/system-status/maintenance-api";
const links = [
  { path: "/", title: "服务概览", icon: IconLayoutDashboard },
  { path: "/accounts", title: "订阅账号", icon: IconUsers },
  { path: "/models", title: "模型与路由", icon: IconStack2 },
  { path: "/keys", title: "访问密钥", icon: IconKey },
  { path: "/usage", title: "用量与诊断", icon: IconChartBar },
  { path: "/costs", title: "费用分析", icon: IconCoins },
  { path: "/system", title: "系统与维护", icon: IconSettings },
];
const sidebarPreference = "codexone.sidebar-collapsed";
/** Static shell geometry avoids AppShell's unconditional inline media-style element under CSP. */
export function WorkspaceFrame({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [opened, setOpened] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(sidebarPreference) === "true";
    } catch {
      return false;
    }
  });
  const location = useLocation();
  const [critical, setCritical] = useState(false);
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [latestRelease, setLatestRelease] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetchSession(controller.signal)
      .then((session) =>
        fetchMaintenance(controller.signal).then((status) => ({
          session,
          status,
        })),
      )
      .then(({ session, status }) => {
        setInstalledVersion(status.version);
        if (status.version) return checkUpdate(session.csrf);
        return null;
      })
      .then((tag) => {
        if (tag) setLatestRelease(tag);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  const hasNewRelease = !!(
    installedVersion &&
    latestRelease &&
    versionComparison(installedVersion, latestRelease) === "有新版本"
  );
  useEffect(() => setOpened(false), [location.pathname]);
  const toggleLabel = collapsed ? "展开侧栏" : "收起侧栏";
  function toggleSidebar() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(sidebarPreference, String(next));
    } catch {
      // The in-memory preference still applies when storage is unavailable.
    }
  }
  const navigation = (
    <Stack gap={6}>
      {links.map(({ path, title, icon: Icon }) => (
        <NavLink
          className={styles.link}
          key={path}
          to={path}
          end
          aria-label={
            path === "/" && critical ? "服务概览（有需要处理的事项）" : title
          }
          title={collapsed ? title : undefined}
          onClick={() => setOpened(false)}
        >
          <Icon size={21} aria-hidden="true" />
          <span className={styles.linkTitle}>{title}</span>
          {path === "/" && critical && (
            <span className={styles.attentionDot} aria-hidden="true" />
          )}
        </NavLink>
      ))}
    </Stack>
  );
  const githubLink = (
    <Tooltip
      label={
        installedVersion
          ? `CodexOne v${installedVersion}${latestRelease ? ` · ${versionComparison(installedVersion, latestRelease)}` : ""}`
          : "在新标签页打开 CodexOne 的 GitHub 仓库"
      }
      position="right"
    >
      <ActionIcon
        className={styles.githubLink}
        component="a"
        href="https://github.com/ximatai/codexone"
        target="_blank"
        rel="noreferrer"
        variant="subtle"
        color="gray"
        size={44}
        aria-label="在新标签页打开 CodexOne 的 GitHub 仓库"
        title={
          installedVersion
            ? `CodexOne v${installedVersion}`
            : "在新标签页打开 CodexOne 的 GitHub 仓库"
        }
      >
        <IconBrandGithub size={21} aria-hidden="true" />
        {hasNewRelease && (
          <span
            className={styles.releaseDot}
            aria-label={`发现新版本 ${latestRelease}`}
          />
        )}
      </ActionIcon>
    </Tooltip>
  );
  return (
    <AttentionNavigation.Provider value={setCritical}>
      <div
        className={styles.workspace}
        data-sidebar-collapsed={collapsed || undefined}
      >
        <header className={styles.header}>
          <Burger
            className={styles.burger}
            opened={opened}
            onClick={() => setOpened((v) => !v)}
            aria-label={opened ? "关闭导航" : "打开导航"}
            size="sm"
          />
          <Group gap="sm" className={styles.brand}>
            <span
              className={`brand-mark ${styles.brandMark}`}
              aria-hidden="true"
            >
              C
            </span>
            <Text fw={700} size="xl">
              CodexOne
            </Text>
          </Group>
          <div className={styles.slot} ref={setSlot} />
        </header>
        <aside id="workspace-sidebar" className={styles.sidebar}>
          <nav aria-label="控制台导航">{navigation}</nav>
          <div className={styles.sidebarActions}>
            {collapsed && githubLink}
            <ActionIcon
              className={styles.sidebarToggle}
              variant="subtle"
              color="gray"
              size={44}
              aria-label={toggleLabel}
              aria-controls="workspace-sidebar"
              aria-expanded={!collapsed}
              title={toggleLabel}
              onClick={toggleSidebar}
            >
              {collapsed ? (
                <IconLayoutSidebarLeftExpand size={21} aria-hidden="true" />
              ) : (
                <IconLayoutSidebarLeftCollapse size={21} aria-hidden="true" />
              )}
            </ActionIcon>
            {!collapsed && githubLink}
          </div>
        </aside>
        <Drawer
          opened={opened}
          onClose={() => setOpened(false)}
          title="CodexOne"
          position="left"
          size={280}
          styles={{ content: { display: "flex", flexDirection: "column" } }}
          classNames={{ body: styles.drawerBody }}
          removeScrollProps={{ removeScrollBar: false }}
          data-ui-overlay={opened || undefined}
          closeButtonProps={{ "aria-label": "关闭导航" }}
        >
          <nav aria-label="控制台导航">{navigation}</nav>
          {githubLink}
        </Drawer>
        <HeaderSlot.Provider value={slot}>
          <div className={styles.content}>{children}</div>
        </HeaderSlot.Provider>
      </div>
    </AttentionNavigation.Provider>
  );
}
