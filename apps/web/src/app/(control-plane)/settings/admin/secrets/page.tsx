"use client";

import { useControlPlane } from "@/app/provider";
import { RepoSecretsView } from "@/features/admin/components/repo-secrets-view";

export default function RepoSecretsPage() {
  const { isSampleMode, authState, factoryData, snapshotRevision, setBanner } = useControlPlane();
  const isAdmin = isSampleMode || !authState?.authEnabled || authState.role === "admin";

  return (
    <RepoSecretsView
      isSampleMode={isSampleMode}
      isAdmin={isAdmin}
      factoryRepos={factoryData?.factory.repositories ?? []}
      snapshotRevision={snapshotRevision}
      onNotice={(msg) => setBanner(msg)}
    />
  );
}
