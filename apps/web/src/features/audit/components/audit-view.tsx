"use client";

import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import { SAMPLE_AUDIT_EVENTS } from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type { AuditEvent, AuditQuery } from "@/types/api";

type AuditScope = "factory" | "organization" | "instance";

interface AuditViewProps {
  factoryId: string | null;
  factoryName?: string;
  organizationId: string | null;
  organizationName?: string;
  isSampleMode: boolean;
  authState: {
    authEnabled: boolean;
    role: string | null;
    factories?: string[];
    factoryRoles?: Record<string, string>;
    organizationRoles?: Record<string, string>;
  } | null;
  snapshotRevision: number;
  onNotice?: (message: string) => void;
}

const ACTION_FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "All actions" },
  { value: "auth.", label: "Auth & sign-in" },
  { value: "invitation.", label: "Invitations" },
  { value: "user.", label: "Users" },
  { value: "api_key.", label: "Personal API keys" },
  { value: "organization.", label: "Organization" },
  { value: "team.", label: "Team" },
  { value: "factory.", label: "Factory" },
  { value: "notification.", label: "Notifications" },
  { value: "provider.", label: "Providers" },
  { value: "gate.", label: "Gates" },
];

function actionTone(action: string): string {
  if (action.startsWith("auth.sign_in_failed") || action.includes("denied") || action.endsWith(".deleted") || action.endsWith(".revoked") || action.endsWith(".removed")) {
    return "border-status-fail/40 bg-status-fail-surface text-status-fail";
  }
  if (action.startsWith("gate.")) {
    return "border-status-warn/40 bg-status-warn-surface text-status-warn";
  }
  if (action.startsWith("notification.") || action.startsWith("provider.")) {
    return "border-signal/40 bg-signal/10 text-signal-text";
  }
  return "border-border bg-muted text-muted-foreground";
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function actorLabel(event: AuditEvent): string {
  if (event.actorName && event.actorEmail && event.actorName !== event.actorEmail) {
    return `${event.actorName} <${event.actorEmail}>`;
  }
  return event.actorEmail ?? event.actorName ?? event.actorUserId ?? "system";
}

function buildQuery(filters: { action: string; actor: string; targetType: string }, cursor?: string): AuditQuery {
  return {
    action: filters.action || undefined,
    actor: filters.actor.trim() || undefined,
    targetType: filters.targetType.trim() || undefined,
    cursor,
    limit: 25,
  };
}

function sampleEventsFor(scope: AuditScope, factoryId: string | null, orgId: string | null): AuditEvent[] {
  if (scope === "instance") return SAMPLE_AUDIT_EVENTS.filter((event) => !event.factoryId);
  if (scope === "organization") {
    return SAMPLE_AUDIT_EVENTS.filter(
      (event) => event.organizationId === (orgId ?? "org-sample-acme") && !event.factoryId,
    );
  }
  return SAMPLE_AUDIT_EVENTS.filter((event) => event.factoryId === (factoryId ?? "ws-sample-storefront") || event.factoryId === "ws-sample-storefront");
}

export function AuditView({
  factoryId,
  factoryName,
  organizationId,
  organizationName,
  isSampleMode,
  authState,
  snapshotRevision,
  onNotice,
}: AuditViewProps) {
  const authEnabled = Boolean(authState?.authEnabled);
  const globalAdmin =
    isSampleMode || !authEnabled || (authState?.role === "admin" && !Array.isArray(authState?.factories));
  const factoryRole = factoryId ? authState?.factoryRoles?.[factoryId] : undefined;
  const canViewFactory =
    isSampleMode ||
    !authEnabled ||
    factoryRole === "owner" ||
    factoryRole === "approver";
  const orgRoles = Object.values(authState?.organizationRoles ?? {});
  const canViewOrganization =
    isSampleMode || !authEnabled || globalAdmin || orgRoles.some((role) => role === "owner" || role === "admin");
  const scopeOptions = useMemo(() => {
    const options: Array<{ value: AuditScope; label: string }> = [
      { value: "factory", label: "Factory" },
    ];
    if (canViewOrganization && (organizationId || isSampleMode || !authEnabled)) {
      options.push({ value: "organization", label: "Organization" });
    }
    if (globalAdmin) options.push({ value: "instance", label: "Instance" });
    return options;
  }, [authEnabled, canViewOrganization, globalAdmin, isSampleMode, organizationId]);

  const [scope, setScope] = useState<AuditScope>("factory");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ action: "", actor: "", targetType: "" });
  const [filters, setFilters] = useState({ action: "", actor: "", targetType: "" });
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (!scopeOptions.some((option) => option.value === scope)) {
      setScope("factory");
    }
  }, [scope, scopeOptions]);

  const scopeAllowed =
    scope === "factory"
      ? canViewFactory
      : scope === "organization"
        ? canViewOrganization && Boolean(organizationId ?? isSampleMode)
        : globalAdmin;

  useEffect(() => {
    if (scopeAllowed) return;
    const fallback = scopeOptions.find((option) => {
      if (option.value === "factory") return canViewFactory;
      if (option.value === "organization") {
        return canViewOrganization && Boolean(organizationId ?? isSampleMode);
      }
      return globalAdmin;
    });
    if (fallback && fallback.value !== scope) setScope(fallback.value);
  }, [
    canViewFactory,
    canViewOrganization,
    globalAdmin,
    isSampleMode,
    organizationId,
    scope,
    scopeAllowed,
    scopeOptions,
  ]);

  const load = useCallback(
    async (append = false, cursor?: string) => {
      if (!scopeAllowed) {
        setEvents([]);
        setNextCursor(undefined);
        setError(null);
        setLoading(false);
        return;
      }
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        if (isSampleMode) {
          const source = sampleEventsFor(scope, factoryId, organizationId);
          const filtered = source.filter((event) => {
            if (filters.action && !event.action.startsWith(filters.action)) return false;
            if (filters.actor && !actorLabel(event).toLowerCase().includes(filters.actor.toLowerCase())) return false;
            if (filters.targetType && event.targetType !== filters.targetType) return false;
            return true;
          });
          setEvents(filtered);
          setNextCursor(undefined);
          setError(null);
          return;
        }
        const query = buildQuery(filters, cursor);
        const res =
          scope === "factory"
            ? await api.listFactoryAudit(factoryId ?? "", query)
            : scope === "organization"
              ? await api.listOrganizationAudit(organizationId ?? "", query)
              : await api.listAdminAudit(query);
        setEvents((prev) => (append ? [...prev, ...res.events] : res.events));
        setNextCursor(res.nextCursor);
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (append) onNotice?.(message);
        else setError(message);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [factoryId, filters, isSampleMode, onNotice, organizationId, scope, scopeAllowed],
  );

  useEffect(() => {
    void load(false);
  }, [load, snapshotRevision]);

  const applyFilters = (event: FormEvent) => {
    event.preventDefault();
    setExpandedId(null);
    setFilters({ ...draft });
  };

  const resetFilters = () => {
    const empty = { action: "", actor: "", targetType: "" };
    setDraft(empty);
    setFilters(empty);
    setExpandedId(null);
  };

  const switchScope = (next: AuditScope) => {
    setScope(next);
    setExpandedId(null);
    setEvents([]);
    setNextCursor(undefined);
  };

  const scopeContextLabel =
    scope === "factory"
      ? factoryName ?? factoryId ?? "No Factory"
      : scope === "organization"
        ? organizationName ?? organizationId ?? "No organization"
        : "Instance admin";

  if (scope === "factory" && !canViewFactory) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-3xl p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
          <div className="rounded-md border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <Lock className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="space-y-1.5">
                <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                  Audit access requires owner or approver
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Security audit events for a Factory are visible to its owners and approvers. Choose
                  another accessible Factory or ask a Factory owner for access.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2.5 font-display text-[32px] leading-none tracking-wide text-foreground">
              <ShieldCheck className="h-5 w-5 text-signal-text" aria-hidden />
              Audit
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="font-mono text-[11px]" data-testid="factory-context">
                {scopeContextLabel}
              </Badge>
              <span className="font-mono text-[11px] text-muted-foreground">Read-only</span>
              {isSampleMode && (
                <span className="font-mono text-[11px] text-muted-foreground">Sample events</span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Audit scope">
            {scopeOptions.map((option) => (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={scope === option.value ? "signal" : "outline"}
                aria-pressed={scope === option.value}
                onClick={() => switchScope(option.value)}
              >
                {option.label}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Refresh audit events"
              onClick={() => void load(false)}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} aria-hidden />
            </Button>
          </div>
        </div>

        <form
          onSubmit={applyFilters}
          className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-card p-3"
          aria-label="Audit filters"
        >
          <label className="flex min-w-36 flex-1 flex-col gap-1 font-mono text-[11px] text-muted-foreground">
            Action
            <select
              aria-label="Action filter"
              value={draft.action}
              onChange={(event) => setDraft((prev) => ({ ...prev, action: event.target.value }))}
              className="h-8 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground"
            >
              {ACTION_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-32 flex-1 flex-col gap-1 font-mono text-[11px] text-muted-foreground">
            Actor
            <Input
              aria-label="Actor filter"
              value={draft.actor}
              onChange={(event) => setDraft((prev) => ({ ...prev, actor: event.target.value }))}
              placeholder="name, email, id"
              className="h-8 font-mono text-xs"
            />
          </label>
          <label className="flex min-w-32 flex-1 flex-col gap-1 font-mono text-[11px] text-muted-foreground">
            Target type
            <Input
              aria-label="Target type filter"
              value={draft.targetType}
              onChange={(event) => setDraft((prev) => ({ ...prev, targetType: event.target.value }))}
              placeholder="factory, gate…"
              className="h-8 font-mono text-xs"
            />
          </label>
          <Button type="submit" size="sm" variant="signal">
            Apply
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={resetFilters}>
            Reset
          </Button>
        </form>

        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-fail/50 bg-status-fail-surface px-4 py-3 font-mono text-xs text-status-fail"
          >
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={() => void load(false)}>
              Try again
            </Button>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            Loading audit events…
          </div>
        ) : events.length === 0 ? (
          <section className="rounded-md border border-border bg-card p-6 text-center">
            <p className="font-mono text-sm text-foreground">No audit events</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Security and configuration changes recorded for this scope appear here.
            </p>
          </section>
        ) : (
          <ul className="space-y-2" aria-label="Audit events">
            {events.map((event) => {
              const expanded = expandedId === event.id;
              return (
                <li
                  key={event.id}
                  data-audit-id={event.id}
                  className="rounded-md border border-border bg-card px-3.5 py-3"
                >
                  <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <Badge
                        variant="outline"
                        className={cn(
                          "max-w-full font-mono text-[10px] break-all whitespace-normal",
                          actionTone(event.action),
                        )}
                      >
                        {event.action}
                      </Badge>
                      <span className="min-w-0 font-mono text-xs font-medium break-all text-foreground">
                        {actorLabel(event)}
                      </span>
                      {event.actorRole && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {event.actorRole}
                        </span>
                      )}
                    </div>
                    <time
                      className="order-3 w-full shrink-0 font-mono text-[11px] text-muted-foreground sm:order-none sm:ml-auto sm:w-auto"
                      dateTime={event.timestamp}
                    >
                      {formatTimestamp(event.timestamp)}
                    </time>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                    <span>
                      target: <span className="text-foreground">{event.targetType}{event.targetId ? `:${event.targetId}` : ""}</span>
                    </span>
                    {event.factoryId && <span>factory: {event.factoryId}</span>}
                    {event.organizationId && <span>org: {event.organizationId}</span>}
                    {event.teamId && <span>team: {event.teamId}</span>}
                  </div>
                  <button
                    type="button"
                    className="mt-2 inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground hover:text-foreground"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? "Hide" : "Show"} metadata for ${event.action}`}
                    onClick={() => setExpandedId(expanded ? null : event.id)}
                  >
                    {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                    Metadata
                  </button>
                  {expanded && (
                    <div className="mt-2 space-y-1 rounded-md border border-border bg-muted/40 p-2.5">
                      <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed text-foreground">
                        {JSON.stringify(event.metadata ?? {}, null, 2)}
                      </pre>
                      {event.userAgent && (
                        <p className="truncate font-mono text-[10px] text-muted-foreground">
                          user-agent: {event.userAgent}
                        </p>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {nextCursor && (
          <div className="flex justify-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => void load(true, nextCursor)}
            >
              {loadingMore && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />}
              Load more
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
