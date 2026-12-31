"use client";

import { Suspense } from "react";
import { useControlPlane } from "@/app/provider";
import { FactoryAccessView } from "@/features/tenancy/components/factory-access-view";

function FactoriesAccessPageClient() {
  const {
    isSampleMode,
    authState,
    organizations,
    teams,
    workspaces,
    activeFactoryId,
    refreshAccessData,
    setBanner,
  } = useControlPlane();

  return (
    <FactoryAccessView
      isSampleMode={isSampleMode}
      authState={authState}
      organizations={organizations}
      teams={teams}
      factories={workspaces}
      activeFactoryId={activeFactoryId}
      onRefresh={refreshAccessData}
      onNotice={(message) => setBanner(message)}
    />
  );
}

export default function FactoriesAccessPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <FactoriesAccessPageClient />
    </Suspense>
  );
}
