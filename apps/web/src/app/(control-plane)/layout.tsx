import type { ReactNode } from "react";
import { ControlPlaneProvider } from "@/app/provider";
import { ControlPlaneShell } from "./_components/control-plane-shell";

export default function ControlPlaneLayout({ children }: { children: ReactNode }) {
  return (
    <div className="dark min-h-screen bg-zinc-950 text-zinc-100">
      <ControlPlaneProvider>
        <ControlPlaneShell>{children}</ControlPlaneShell>
      </ControlPlaneProvider>
    </div>
  );
}
