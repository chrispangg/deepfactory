"use client";

import { Suspense, useEffect } from "react";
import { useControlPlane } from "@/app/provider";
import { NotificationsView } from "@/features/notifications/components/notifications-view";

function NotificationsPageClient() {
  const {
    isSampleMode,
    authState,
    workspaces,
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

  const requestedFactoryId = activeFactoryId ?? (isSampleMode ? "ws-sample-storefront" : null);
  const activeFactory = workspaces.find((item) => item.factory.id === requestedFactoryId)?.factory;
  const factoryName = activeFactory?.name ?? (isSampleMode ? "storefront" : undefined);

  return (
    <NotificationsView
      factoryId={requestedFactoryId}
      factoryName={factoryName}
      isSampleMode={isSampleMode}
      authState={authState}
      snapshotRevision={snapshotRevision}
      onNotice={(message) => setBanner(message)}
    />
  );
}

export default function NotificationsPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <NotificationsPageClient />
    </Suspense>
  );
}
