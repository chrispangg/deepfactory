import { Suspense } from "react";
import { LegacyRedirect } from "../../../_components/legacy-redirect";

export default function LegacyAdminBlueprintPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
