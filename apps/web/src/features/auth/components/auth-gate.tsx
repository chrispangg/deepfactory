"use client";

import { AlertCircle, KeyRound, Loader2, Lock, Workflow } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type AuthMeResponse } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";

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
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-4 text-zinc-100">
      <Card className="w-full max-w-md border border-zinc-800/90 bg-zinc-900/80 text-zinc-100 shadow-2xl shadow-black/60 ring-0">
        <CardHeader className="space-y-3 pb-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-500/35 bg-emerald-500/15 text-emerald-400">
              <Workflow className="h-5 w-5" />
            </div>
            <div>
              <CardTitle className="text-base font-semibold tracking-tight text-zinc-100">
                SpecFoundry Control Plane
              </CardTitle>
              <CardDescription className="text-xs text-zinc-400">
                Authentication required for this workspace
              </CardDescription>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-2">
          <p className="text-xs leading-relaxed text-zinc-400">
            Sign in with your team API key to access blueprints, cloud agent runs, human gates, and
            benchmarks. Your session is stored in an <span className="font-mono text-zinc-300">HttpOnly</span> cookie.
          </p>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="sf-api-key"
                className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
              >
                <KeyRound className="h-3.5 w-3.5 text-zinc-400" />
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
                className="h-9 border-zinc-700/90 bg-zinc-950/90 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:border-emerald-500/60 focus-visible:ring-emerald-500/20"
              />
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>{error}</span>
              </div>
            )}

            <Button
              type="submit"
              disabled={submitting}
              className="h-9 w-full bg-emerald-600 text-xs font-medium text-white hover:bg-emerald-500"
            >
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
