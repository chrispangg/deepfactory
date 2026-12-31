"use client";

import { AlertCircle, KeyRound, Loader2, Lock } from "lucide-react";
import { useState, type FormEvent } from "react";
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
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const [apiKey, setApiKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setError("Enter your API key to sign in.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const result = await api.login(trimmed);
      if (result.authenticated) {
        setApiKey("");
        onAuthenticated(result);
      } else {
        setError("Authentication failed. Check your API key and try again.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid API key.");
    } finally {
      setSubmitting(false);
    }
  };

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
              <CardTitle className="font-display text-[28px] leading-none font-normal text-foreground">
                DeepFactory Control Plane
              </CardTitle>
              <CardDescription className="mt-1 font-mono text-xs text-muted-foreground">
                Authentication required for this Control Plane
              </CardDescription>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-2">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Sign in with your team API key to access blueprints, cloud agent runs, human gates, and
            benchmarks. Your session is stored in an{" "}
            <span className="font-mono text-foreground">HttpOnly</span> cookie.
          </p>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="sf-api-key"
                className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground"
              >
                <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                API Key
              </label>
              <Input
                id="sf-api-key"
                type="password"
                autoComplete="current-password"
                autoFocus
                placeholder="sf_key_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={submitting}
                className="h-9 font-mono text-xs"
              />
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <Button type="submit" disabled={submitting} className="h-9 w-full text-xs">
              {submitting ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  Signing in...
                </>
              ) : (
                <>
                  <Lock className="mr-1.5 h-3.5 w-3.5" />
                  Sign In
                </>
              )}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
