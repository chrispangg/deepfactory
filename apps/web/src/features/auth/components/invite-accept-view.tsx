"use client";

import { AlertCircle, CheckCircle2, Loader2, UserPlus } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { api, type AuthMeResponse } from "@/lib/api-client";
import { ACCESS_ROUTE } from "@/lib/control-plane-routes";

type InviteState =
  | { status: "idle" }
  | { status: "checking" }
  | {
      status: "valid";
      email: string;
      role: string;
      scope: string;
      targetId?: string;
    }
  | { status: "accepted"; scope: string; role: string; targetId?: string }
  | { status: "invalid"; reason: string };

function readToken(): string | null {
  if (typeof window === "undefined") return null;
  const match = /^\/invite\/([^/?#]+)/.exec(window.location.pathname);
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  if (window.location.pathname.replace(/\/+$/, "") === "/invite") {
    return new URLSearchParams(window.location.search).get("token");
  }
  return null;
}

function reasonText(reason?: string): string {
  switch (reason) {
    case "invitation_expired":
      return "Invitation expired.";
    case "invitation_used":
      return "Invitation already used.";
    case "invitation_revoked":
      return "Invitation revoked.";
    case "invitation_email_mismatch":
      return "Wrong email address.";
    default:
      return "Invalid invitation link.";
  }
}

export function InviteAcceptView({ authState }: { authState: AuthMeResponse | null }) {
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<InviteState>({ status: "idle" });
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const found = readToken();
    setToken(found);
    if (!found) {
      setState({ status: "invalid", reason: "invitation_invalid" });
      return;
    }
    let active = true;
    setState({ status: "checking" });
    void (async () => {
      try {
        const result = await api.claimInvite(found);
        if (!active) return;
        if (!result.valid) {
          setState({ status: "invalid", reason: result.reason ?? "invitation_invalid" });
          return;
        }
        const extended = result as typeof result & {
          targetRole?: string;
          scope?: string;
          targetType?: string;
          targetId?: string;
          factoryId?: string;
          teamId?: string;
          organizationId?: string;
        };
        setState({
          status: "valid",
          email: result.email ?? "",
          role: extended.targetRole ?? result.role ?? "member",
          scope: extended.scope ?? extended.targetType ?? "instance",
          ...(extended.targetId ?? extended.factoryId ?? extended.teamId ?? extended.organizationId
            ? {
                targetId:
                  extended.targetId ??
                  extended.factoryId ??
                  extended.teamId ??
                  extended.organizationId,
              }
            : {}),
        });
      } catch (err) {
        if (!active) return;
        const data =
          err && typeof err === "object" && "data" in err
            ? ((err as { data?: { reason?: string } }).data ?? undefined)
            : undefined;
        setState({ status: "invalid", reason: data?.reason ?? "invitation_invalid" });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const accept = async () => {
    if (!token || state.status !== "valid") return;
    setAccepting(true);
    setError(null);
    try {
      const res = await api.acceptInvitation(token);
      setState({
        status: "accepted",
        scope: res.targetType,
        role: res.role,
        ...(res.targetId ? { targetId: res.targetId } : {}),
      });
      const params = new URLSearchParams();
      if (res.targetType === "factory") params.set("factory", res.targetId);
      if (res.targetType === "team") params.set("team", res.targetId);
      if (res.targetType === "organization") params.set("org", res.targetId);
      const target = params.toString()
        ? `${ACCESS_ROUTE}?${params.toString()}`
        : ACCESS_ROUTE;
      window.setTimeout(() => window.location.assign(target), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not accept the invitation.");
    } finally {
      setAccepting(false);
    }
  };

  const signedInEmail = authState?.email ?? null;
  const mismatch =
    state.status === "valid" &&
    signedInEmail !== null &&
    signedInEmail.toLowerCase() !== state.email.toLowerCase();

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-xl items-center justify-center p-4 sm:p-6">
      <Card className="w-full border-2 border-border-strong bg-card text-card-foreground">
        <CardHeader className="space-y-2">
          <CardTitle className="font-display text-[28px] leading-none font-normal text-foreground">
            Accept invitation
          </CardTitle>
          <CardDescription className="font-mono text-xs text-muted-foreground">
            One-time invite
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {state.status === "checking" && (
            <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
              Checking invitation...
            </p>
          )}

          {state.status === "invalid" && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>{reasonText(state.reason)}</span>
            </div>
          )}

          {state.status === "valid" && (
            <>
              <div className="space-y-2 rounded-md border border-border bg-muted/25 p-3 font-mono text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-muted-foreground">Email</span>
                  <span className="text-foreground">{state.email}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="capitalize">
                    {state.scope}
                  </Badge>
                  <Badge variant="outline" className="capitalize">
                    {state.role}
                  </Badge>
                  {state.targetId && (
                    <span className="text-[11px] text-muted-foreground">{state.targetId}</span>
                  )}
                </div>
                {signedInEmail && (
                  <p className="text-[11px] text-muted-foreground">
                    Signed in as <span className="text-foreground">{signedInEmail}</span>
                  </p>
                )}
              </div>
              {mismatch && (
                <div
                  role="alert"
                  className="rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail"
                >
                  Invitation is for {state.email}. Sign in with that email.
                </div>
              )}
              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail"
                >
                  {error}
                </div>
              )}
              <Button
                type="button"
                disabled={accepting || mismatch}
                onClick={() => void accept()}
                className="h-9 w-full text-xs"
              >
                {accepting ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                ) : (
                  <UserPlus className="mr-1.5 size-3.5" aria-hidden />
                )}
                Accept invitation
              </Button>
            </>
          )}

          {state.status === "accepted" && (
            <div
              role="status"
              className="space-y-2 rounded-md border border-status-ok/40 bg-status-ok-surface p-3 text-xs text-foreground"
            >
              <p className="flex items-center gap-2 font-mono font-medium">
                <CheckCircle2 className="size-4 text-status-ok" aria-hidden />
                Invitation accepted
              </p>
              <p>
                Joined {state.scope} as {state.role}.
              </p>
            </div>
          )}

          <div className="flex flex-wrap gap-3 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground">
            <Link href={ACCESS_ROUTE} className="underline underline-offset-4 hover:text-foreground">
              Factories &amp; access
            </Link>
            <Link href="/" className="underline underline-offset-4 hover:text-foreground">
              Control Plane
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
