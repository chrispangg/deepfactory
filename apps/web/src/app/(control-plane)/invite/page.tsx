"use client";

import Link from "next/link";

/**
 * `/invite/<token>` links are rewritten to this static page by the Control Plane server, and the
 * sign-in gate reads the token from the URL to show the invitation-aware account setup screen.
 */
export default function InvitePage() {
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="font-display text-[28px] text-foreground">Invitation link</h1>
      <p className="text-sm leading-relaxed text-muted-foreground">
        Open this link while signed out to accept your invitation. If you are already signed in,{" "}
        <Link href="/" className="text-signal-text underline underline-offset-4">
          go to the Control Plane
        </Link>
        .
      </p>
    </div>
  );
}
