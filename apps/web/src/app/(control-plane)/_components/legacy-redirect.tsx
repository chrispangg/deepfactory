"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { resolveLegacyRoute } from "@/lib/control-plane-routes";

export function LegacyRedirect() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const target = resolveLegacyRoute(pathname, searchParams.toString());

  useEffect(() => {
    if (target) router.replace(target);
  }, [target, router]);

  return null;
}
