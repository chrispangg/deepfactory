import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceViewProvider } from "../src/components/workspace-view";
import { FactoryManagerHeader } from "../src/features/factory-manager/components/factory-manager-header";
import { getSampleWorkspaceDetail } from "../src/lib/sample-data";

const detail = getSampleWorkspaceDetail("ws-sample-storefront")!;

function renderHeader(onOpenPanels?: () => void): string {
  return renderToStaticMarkup(
    createElement(
      WorkspaceViewProvider,
      null,
      createElement(FactoryManagerHeader, { detail, onOpenPanels }),
    ),
  );
}

describe("FactoryManagerHeader right-pane toggle", () => {
  test("is absent from Simple even when a caller passes onOpenPanels", () => {
    const html = renderHeader(() => {});
    expect(html).toContain("Factory details");
    expect(html).not.toContain("Open panels");
  });

  test("stays available in Advanced when panels are not docked", () => {
    const key = "deepfactory:workspace-view";
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (name: string) => (name === key ? "advanced" : null),
        },
      },
    });
    try {
      const html = renderHeader(() => {});
      expect(html).toContain("Open panels");
      expect(html).toContain("Factory Manager");
    } finally {
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
