"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useControlPlane } from "@/app/provider";
import { NewFactoryDialog } from "@/components/new-factory-dialog";
import { FactorySwitcher } from "@/features/tenancy/components/factory-switcher";
import { ACCESS_ROUTE, managerRoute } from "@/lib/control-plane-routes";

export function AppFactorySwitcher({ variant = "sidebar" }: { variant?: "sidebar" | "topbar" }) {
  const router = useRouter();
  const {
    isSampleMode,
    authState,
    factoryData,
    workspaces,
    organizations,
    teams,
    activeFactoryId,
    setActiveFactory,
    handleCreateWorkspace,
  } = useControlPlane();
  const [createOpen, setCreateOpen] = useState(false);
  const capabilitiesAllowCreate =
    isSampleMode ||
    !authState?.authEnabled ||
    (authState.role !== "viewer" && authState.role !== "approver");

  return (
    <>
      <FactorySwitcher
        variant={variant}
        factories={workspaces}
        organizations={organizations}
        teams={teams}
        activeFactoryId={activeFactoryId}
        canCreate={!process.env.NEXT_PUBLIC_DEMO_REQUEST && capabilitiesAllowCreate}
        onSelect={(factoryId) => {
          setActiveFactory(factoryId);
          router.push(managerRoute(factoryId));
        }}
        onCreate={() => setCreateOpen(true)}
        onManage={() => router.push(ACCESS_ROUTE)}
      />
      <NewFactoryDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        factory={factoryData?.factory}
        organizations={organizations}
        teams={teams}
        defaultOrganizationId={
          activeFactoryId
            ? workspaces.find((item) => item.factory.id === activeFactoryId)?.factory.organizationId
            : undefined
        }
        onCreate={async (payload) => {
          const created = await handleCreateWorkspace(payload);
          if (!created) return false;
          setActiveFactory(created.id);
          router.push(managerRoute(created.id));
          return true;
        }}
      />
    </>
  );
}
