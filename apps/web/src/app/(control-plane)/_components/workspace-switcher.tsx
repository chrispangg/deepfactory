"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useControlPlane } from "@/app/provider";
import { NewWorkspaceDialog } from "@/components/new-workspace-dialog";
import { WorkspaceSwitcher } from "@/features/workspaces/components/workspace-switcher";
import { ACCESS_ROUTE, managerRoute } from "@/lib/control-plane-routes";

export function AppWorkspaceSwitcher({ variant = "sidebar" }: { variant?: "sidebar" | "topbar" }) {
  const router = useRouter();
  const {
    isSampleMode,
    authState,
    factoryData,
    workspaces,
    organizations,
    teams,
    activeWorkspaceId,
    setActiveWorkspace,
    handleCreateWorkspace,
  } = useControlPlane();
  const [createOpen, setCreateOpen] = useState(false);
  const canCreate =
    !process.env.NEXT_PUBLIC_DEMO_REQUEST &&
    (isSampleMode || !authState?.authEnabled || authState.role !== "viewer");

  return (
    <>
      <WorkspaceSwitcher
        variant={variant}
        workspaces={workspaces}
        organizations={organizations}
        teams={teams}
        activeWorkspaceId={activeWorkspaceId}
        canCreate={canCreate}
        onSelect={(workspaceId) => {
          setActiveWorkspace(workspaceId);
          router.push(managerRoute(workspaceId));
        }}
        onCreate={() => setCreateOpen(true)}
        onManage={() => router.push(ACCESS_ROUTE)}
      />
      <NewWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        factory={factoryData?.factory}
        organizations={organizations}
        teams={teams}
        defaultOrganizationId={
          activeWorkspaceId
            ? workspaces.find((item) => item.workspace.id === activeWorkspaceId)?.workspace.organizationId
            : undefined
        }
        onCreate={async (payload) => {
          const created = await handleCreateWorkspace(payload);
          if (!created) return false;
          setActiveWorkspace(created.id);
          router.push(managerRoute(created.id));
          return true;
        }}
      />
    </>
  );
}
