"use client";

import { useControlPlane } from "@/app/provider";
import { ProvidersView } from "@/features/admin/components/providers-view";

export default function ProvidersPage() {
  const {
    isSampleMode,
    authState,
    snapshotRevision,
    setBanner,
    refreshOnboarding,
    providerDefaults,
  } = useControlPlane();
  const isAdmin = isSampleMode || !authState?.authEnabled || authState.role === "admin";

  return (
    <ProvidersView
      isSampleMode={isSampleMode}
      isAdmin={isAdmin}
      providerDefaults={providerDefaults}
      snapshotRevision={snapshotRevision}
      onBanner={(msg) => setBanner(msg)}
      onProvidersChanged={() => void refreshOnboarding()}
    />
  );
}
