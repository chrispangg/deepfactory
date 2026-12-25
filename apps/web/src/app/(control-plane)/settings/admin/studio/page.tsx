import { Suspense } from "react";
import { LegacyRedirect } from "../../../_components/legacy-redirect";

export default function LegacyAdminStudioPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
