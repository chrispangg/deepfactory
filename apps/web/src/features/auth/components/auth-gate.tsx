"use client";

import {
  AlertCircle,
  ArrowRight,
  Globe,
  Loader2,
  Lock,
  LogIn,
  Mail,
  ShieldCheck,
  UserPlus,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { BrandMark } from "@/components/brand-mark";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { api, type AuthMeResponse } from "@/lib/api-client";

interface AuthGateProps {
  onAuthenticated: (auth: AuthMeResponse) => void;
  initialAuth?: AuthMeResponse | null;
}

type InviteState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "valid"; email?: string; role?: string; scope?: string }
  | { status: "invalid"; reason: string };

function inviteTokenFromLocation(): string | null {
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

function reasonText(reason: string | undefined): string {
  switch (reason) {
    case "invitation_expired":
      return "This invitation has expired.";
    case "invitation_used":
      return "This invitation has already been used.";
    case "invitation_revoked":
      return "This invitation was revoked.";
    case "invitation_email_mismatch":
      return "That account's email does not match this invitation.";
    default:
      return "This invitation link is not valid.";
  }
}

function OAuthButtons({
  providers,
  disabled,
  onProvider,
}: {
  providers: AuthMeResponse["providers"];
  disabled: boolean;
  onProvider: (provider: "google" | "github") => void;
}) {
  if (!providers?.google && !providers?.github) return null;
  return (
    <div className="space-y-2">
      {providers.google && (
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => onProvider("google")}
          className="h-9 w-full text-xs"
        >
          <Globe className="mr-1.5 h-3.5 w-3.5" />
          Continue with Google
        </Button>
      )}
      {providers.github && (
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() => onProvider("github")}
          className="h-9 w-full text-xs"
        >
          <Globe className="mr-1.5 h-3.5 w-3.5" />
          Continue with GitHub
        </Button>
      )}
      {providers.emailPassword && (
        <div className="flex items-center gap-2 py-1 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
          <span className="h-px flex-1 bg-border" />
          or with email
          <span className="h-px flex-1 bg-border" />
        </div>
      )}
    </div>
  );
}

export function AuthGate({ onAuthenticated, initialAuth }: AuthGateProps) {
  const [authInfo, setAuthInfo] = useState<AuthMeResponse | null>(initialAuth ?? null);
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [invite, setInvite] = useState<InviteState>({ status: "idle" });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const token = inviteTokenFromLocation();
    if (token) setInviteToken(token);
    void (async () => {
      try {
        const me = await api.getAuthMe();
        setAuthInfo(me);
      } catch {
        // Keep the state handed in by the shell.
      }
    })();
  }, []);

  useEffect(() => {
    if (!inviteToken) return;
    let active = true;
    setInvite({ status: "checking" });
    void (async () => {
      try {
        const result = await api.claimInvite(inviteToken);
        if (!active) return;
        if (!result.valid) {
          setInvite({ status: "invalid", reason: result.reason ?? "invitation_invalid" });
          return;
        }
        setInvite({ status: "valid", email: result.email, role: result.role });
        if (result.email) setEmail(result.email);
      } catch (err) {
        if (!active) return;
        const data = err instanceof Error ? (err as { data?: { reason?: string } }).data : undefined;
        setInvite({ status: "invalid", reason: data?.reason ?? "invitation_invalid" });
      }
    })();
    return () => {
      active = false;
    };
  }, [inviteToken]);

  const bootstrapRequired = Boolean(authInfo?.bootstrapRequired);
  const inviteActive = invite.status === "valid";
  const mode: "setup" | "invite" | "login" = bootstrapRequired
    ? "setup"
    : inviteActive
      ? "invite"
      : "login";
  const providers = authInfo?.providers ?? { emailPassword: true, google: false, github: false };

  const finishSignIn = async () => {
    const me = await api.getAuthMe();
    if (!me.authenticated) {
      throw new Error("Sign-in did not create a session. Try again.");
    }
    onAuthenticated(me);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail) {
      setError("Enter your email address.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    if ((mode === "setup" || mode === "invite") && password.length < 8) {
      setError("Use a password with at least 8 characters.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === "setup" || mode === "invite") {
        await api.signUpEmail({
          name: name.trim() || trimmedEmail.split("@")[0] || "Member",
          email: trimmedEmail,
          password,
        });
      } else {
        await api.signInEmail({ email: trimmedEmail, password });
      }
      await finishSignIn();
    } catch (err) {
      const data = err instanceof Error ? (err as { data?: { message?: string; code?: string } }).data : undefined;
      if (mode === "invite" && data?.code?.startsWith("invitation")) {
        setError(reasonText(data.code));
      } else {
        setError(err instanceof Error ? err.message : "Sign-in failed.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleOAuth = async (provider: "google" | "github") => {
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.signInSocial(provider, "/");
      if (result.url) {
        window.location.assign(result.url);
        return;
      }
      setError("The OAuth provider didn't return a sign-in URL.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "OAuth sign-in failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    mode === "setup"
      ? "Set up your instance"
      : mode === "invite"
        ? "Accept your invitation"
        : "Sign in to DeepFactory";

  const description =
    mode === "setup"
      ? "Create the first instance admin account. After this, sign-up is invitation-only."
      : mode === "invite"
        ? `You've been invited as ${invite.status === "valid" ? invite.email : "a member"} (${invite.status === "valid" ? invite.role : "member"}).`
        : "Use your account or a personal API key with the CLI.";

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background p-4 text-foreground">
      <div className="absolute top-3 right-3">
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-md border-2 border-border-strong bg-card text-card-foreground">
        <CardHeader className="space-y-2 pb-2">
          <div className="flex items-center gap-3">
            <BrandMark size={28} />
            <div>
              <CardTitle className="font-display text-[26px] leading-none font-normal text-foreground">
                {title}
              </CardTitle>
              <CardDescription className="mt-1 font-mono text-xs text-muted-foreground">
                {description}
              </CardDescription>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-2">
          {invite.status === "checking" && (
            <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Checking invitation…
            </div>
          )}

          {invite.status === "invalid" && (
            <div className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{reasonText(invite.reason)} Ask an admin for a new link, or sign in below.</span>
            </div>
          )}

          {mode === "setup" && (
            <div className="flex items-start gap-2 rounded-md border border-signal/40 bg-secondary px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-signal-text" />
              <span>
                First-run bootstrap: this account becomes the instance admin and can invite the rest
                of your team.
              </span>
            </div>
          )}

          {mode === "invite" && (
            <div className="rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-[11px] text-muted-foreground">
              Sign up with <span className="text-foreground">{invite.status === "valid" ? invite.email : "the invited email"}</span>
              {providers.google || providers.github ? " or use the matching OAuth account." : "."}
            </div>
          )}

          <OAuthButtons
            providers={providers}
            disabled={submitting || invite.status === "checking"}
            onProvider={(provider) => void handleOAuth(provider)}
          />

          {providers.emailPassword && invite.status !== "checking" && (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
              {(mode === "setup" || mode === "invite") && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="sf-auth-name"
                    className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground"
                  >
                    <UserPlus className="h-3.5 w-3.5 text-muted-foreground" />
                    Name
                  </label>
                  <Input
                    id="sf-auth-name"
                    type="text"
                    autoComplete="name"
                    placeholder="Ada Lovelace"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={submitting}
                    className="h-9 text-xs"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="sf-auth-email"
                  className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground"
                >
                  <Mail className="h-3.5 w-3.5 text-muted-foreground" />
                  Email
                </label>
                <Input
                  id="sf-auth-email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@company.com"
                  value={email}
                  readOnly={mode === "invite"}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={submitting}
                  className="h-9 text-sm"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="sf-auth-password"
                  className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground"
                >
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                  Password
                </label>
                <Input
                  id="sf-auth-password"
                  type="password"
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  placeholder={mode === "login" ? "Your password" : "At least 8 characters"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  className="h-9 text-sm"
                />
              </div>

              {error && (
                <div className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {notice && (
                <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  {notice}
                </div>
              )}

              <Button type="submit" disabled={submitting} className="h-9 w-full text-xs">
                {submitting ? (
                  <>
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    Working…
                  </>
                ) : mode === "setup" ? (
                  <>
                    <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
                    Create instance admin
                  </>
                ) : mode === "invite" ? (
                  <>
                    <UserPlus className="mr-1.5 h-3.5 w-3.5" />
                    Accept invitation
                  </>
                ) : (
                  <>
                    <LogIn className="mr-1.5 h-3.5 w-3.5" />
                    Sign in
                  </>
                )}
              </Button>
            </form>
          )}

          {mode === "login" && (
            <div className="space-y-2 border-t border-border pt-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
              <p className="flex items-start gap-2">
                <ArrowRight className="mt-0.5 h-3 w-3 shrink-0 text-signal-text" />
                <span>
                  Registration is invitation-only. Ask an instance admin for an invite link, then
                  open it to create your account.
                </span>
              </p>
              <p>
                For the CLI or REST API, create a personal API key under{" "}
                <span className="text-foreground">Settings → Account</span> and use{" "}
                <code className="rounded-sm border border-border bg-muted px-1 py-0.5 text-[10px] text-foreground">
                  DEEPFACTORY_API_TOKEN
                </code>
                .
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
