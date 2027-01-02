"use client";

import { useControlPlane } from "@/app/provider";
import { BudgetsView } from "@/features/admin/components/budgets-view";

export default function BudgetsPage() {
  const { isSampleMode, authState } = useControlPlane();
  const isAdmin = isSampleMode || !authState?.authEnabled || authState.role === "admin";

  return <BudgetsView isSampleMode={isSampleMode} isAdmin={isAdmin} />;
}
