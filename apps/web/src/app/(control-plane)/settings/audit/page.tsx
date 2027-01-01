"use client";

import { Suspense, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { AuditView } from "@/features/audit/components/audit-view";

function AuditPageClient() {
  const {
    isSampleMode,
    authState,
    workspaces,
    organizations,
    activeFactoryId,
    setActiveFactory,
    snapshotRevision,
    setBanner,
  } = useControlPlane();

  // Static export has no server routing; honor `?factory=<id>` as the Factory selector.
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("factory");
    if (requested && requested !== activeFactoryId) {
      setActiveFactory(requested);
    }
  }, [activeFactoryId, setActiveFactory]);

  const requestedFactoryId =
    activeFactoryId ?? (isSampleMode ? "ws-sample-storefront" : null);
  const activeFactory = workspaces.find((item) => item.factory.id === requestedFactoryId)?.factory;
  const factoryName = activeFactory?.name ?? (isSampleMode ? "storefront" : undefined);
  const organizationId =
    activeFactory?.organizationId ??
    (isSampleMode ? "org-sample-acme" : organizations[0]?.id ?? null);
  const organizationName =
    organizations.find((org) => org.id === organizationId)?.name ??
    (isSampleMode ? "Acme Engineering" : undefined);

  return (
    <AuditView
      factoryId={requestedFactoryId}
      factoryName={factoryName}
      organizationId={organizationId}
      organizationName={organizationName}
      isSampleMode={isSampleMode}
      authState={authState}
      snapshotRevision={snapshotRevision}
      onNotice={(message) => setBanner(message)}
    />
  );
}

export default function AuditPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <AuditPageClient />
    </Suspense>
  );
}
