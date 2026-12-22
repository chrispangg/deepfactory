"use client";

import { RootProvider } from "fumadocs-ui/provider/next";
import type { ReactNode } from "react";
import { StaticSearchDialog } from "./static-search-dialog";

export function FumadocsProvider({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      search={{ SearchDialog: StaticSearchDialog }}
      theme={{
        defaultTheme: "dark",
        enableSystem: false,
      }}
    >
      {children}
    </RootProvider>
  );
}
