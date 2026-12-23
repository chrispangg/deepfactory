import { Suspense } from "react";
import { LegacyRedirect } from "../_components/legacy-redirect";

export default function LegacyGatesPage() {
  return (
    <Suspense>
      <LegacyRedirect />
    </Suspense>
  );
}
