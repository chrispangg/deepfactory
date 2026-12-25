import type { ReactNode } from "react";
import { ControlPlaneProvider } from "@/app/provider";
import { ControlPlaneShell } from "./_components/control-plane-shell";

export default function ControlPlaneLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <ControlPlaneProvider>
        <ControlPlaneShell>{children}</ControlPlaneShell>
      </ControlPlaneProvider>
    </div>
  );
}
