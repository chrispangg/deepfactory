"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { ProviderOnboardingWizard } from "@/features/admin/components/provider-onboarding-wizard";
import { HOME_ROUTE } from "@/lib/control-plane-routes";

/**
 * `/onboarding` — the admin-only first-run setup wizard (step 1, the admin sign-in, is the
 * existing AuthGate the shell renders before any page).
 *
 * An admin stays here while the server reports `required` or `in_progress` (resumable). Everyone
 * else — non-admins, sample mode, and admins who already finished or skipped setup — is sent home
 * so the wizard never renders for them. The admin who just completed step 4 stays on the summary
 * even though the server now reports `done`.
 */
export default function OnboardingPage() {
  const router = useRouter();
  const { isSampleMode, authState, onboarding, refreshOnboarding, loadSnapshot } =
    useControlPlane();
  const [completed, setCompleted] = useState(false);

  const canStayHere =
    !isSampleMode &&
    onboarding !== null &&
    onboarding.canManage &&
    (onboarding.required || onboarding.status === "in_progress" || completed);

  useEffect(() => {
    if (isSampleMode) {
      router.replace(HOME_ROUTE);
      return;
    }
    if (!onboarding || completed) return;
    if (!onboarding.canManage || (onboarding.status !== "in_progress" && !onboarding.required)) {
      router.replace(HOME_ROUTE);
    }
  }, [isSampleMode, onboarding, completed, router]);

  if (!canStayHere) {
    return (
      <div className="flex h-full items-center justify-center bg-background text-muted-foreground">
        <div className="flex items-center gap-2.5 font-mono text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-signal-text" />
          Preparing setup...
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-background">
      <ProviderOnboardingWizard
        signedInAs={authState?.authenticated ? authState.user : null}
        initialStatus={onboarding!}
        refreshOnboarding={refreshOnboarding}
        onDefaultsSaved={() => loadSnapshot()}
        onCompleted={() => setCompleted(true)}
      />
    </div>
  );
}
