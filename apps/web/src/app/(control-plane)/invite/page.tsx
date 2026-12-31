"use client";

import { useControlPlane } from "@/app/provider";
import { InviteAcceptView } from "@/features/auth/components/invite-accept-view";

/**
 * `/invite/<token>` links are rewritten to this static page by the Control Plane server.
 * Signed-out visitors see the AuthGate signup flow; signed-in users get the accept flow here.
 */
export default function InvitePage() {
  const { authState } = useControlPlane();
  return <InviteAcceptView authState={authState} />;
}
