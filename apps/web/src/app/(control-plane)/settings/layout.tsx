import type { ReactNode } from "react";
import { SettingsNav } from "../_components/settings-nav";

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      <SettingsNav />
      <div className="min-h-0 min-w-0 flex-1">{children}</div>
    </div>
  );
}
