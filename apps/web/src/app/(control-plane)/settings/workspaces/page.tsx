"use client";

import { Suspense } from "react";
import { useControlPlane } from "@/app/provider";
import { WorkspaceAccessView } from "@/features/workspaces/components/workspace-access-view";

function WorkspaceAccessPageClient() {
  const {
    isSampleMode,
    authState,
    organizations,
    teams,
    workspaces,
    activeWorkspaceId,
    refreshAccessData,
    setBanner,
  } = useControlPlane();

  return (
    <WorkspaceAccessView
      isSampleMode={isSampleMode}
      authState={authState}
      organizations={organizations}
      teams={teams}
      workspaces={workspaces}
      activeWorkspaceId={activeWorkspaceId}
      onRefresh={refreshAccessData}
      onNotice={(message) => setBanner(message)}
    />
  );
}

export default function WorkspaceAccessPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <WorkspaceAccessPageClient />
    </Suspense>
  );
}
