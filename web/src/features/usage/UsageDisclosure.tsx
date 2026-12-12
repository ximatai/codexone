import { Accordion } from "@mantine/core";
import type { ReactNode } from "react";

export function UsageDisclosure({
  lazy = false,
  title,
  children,
  className,
}: {
  lazy?: boolean;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Accordion
      keepMounted={lazy ? false : undefined}
      variant="default"
      className={className}
      styles={{
        item: { border: 0 },
        control: {
          padding: "4px 0",
          fontSize: "var(--mantine-font-size-sm)",
          color: "var(--app-accent)",
        },
        content: { padding: "8px 0" },
      }}
    >
      <Accordion.Item value="content">
        <Accordion.Control>{title}</Accordion.Control>
        <Accordion.Panel>{children}</Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
