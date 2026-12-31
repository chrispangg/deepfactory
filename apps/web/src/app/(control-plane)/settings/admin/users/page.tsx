"use client";

import { useControlPlane } from "@/app/provider";
import { UsersView } from "@/features/admin/components/users-view";

export default function AdminUsersPage() {
  const { isSampleMode, authState, setBanner } = useControlPlane();
  const isAdmin = isSampleMode || !authState?.authEnabled || authState.role === "admin";

  return (
    <UsersView
      isSampleMode={isSampleMode}
      isAdmin={isAdmin}
      currentUserId={authState?.userId ?? null}
      onNotice={(message) => setBanner(message)}
    />
  );
}
