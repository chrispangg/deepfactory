"use client";

import {
  Bell,
  Check,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Send,
  Trash2,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import {
  SAMPLE_MODE_WRITE_NOTICE,
  SAMPLE_NOTIFICATION_DELIVERIES,
  SAMPLE_NOTIFICATION_SUBSCRIPTIONS,
} from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type {
  NotificationDelivery,
  NotificationKind,
  NotificationSubscription,
  NotificationUpdateRequest,
} from "@/types/api";

interface NotificationsViewProps {
  factoryId: string | null;
  factoryName?: string;
  isSampleMode: boolean;
  authState: {
    authEnabled: boolean;
    role: string | null;
    factoryRoles?: Record<string, string>;
  } | null;
  snapshotRevision: number;
  onNotice?: (message: string) => void;
}

const EVENT_OPTIONS: Array<{ value: string; label: string; short: string }> = [
  { value: "run_updated", label: "Run finished/failed", short: "Runs" },
  { value: "gate_opened", label: "Gate needs answer", short: "Gates" },
  { value: "gate_answered", label: "Gate answered", short: "Gate answers" },
  { value: "question_opened", label: "Question opened", short: "Questions" },
  { value: "question_answered", label: "Question answered", short: "Answers" },
  { value: "task_updated", label: "Task changes", short: "Tasks" },
  { value: "blueprint_run_created", label: "Task started", short: "Task start" },
  { value: "blueprint_run_updated", label: "Task updated", short: "Task updates" },
  { value: "library_document_updated", label: "Library updated", short: "Library" },
  { value: "factory_updated", label: "Factory updated", short: "Factory" },
  { value: "scores_updated", label: "Scores updated", short: "Scores" },
];

const T3_PRESET_EVENTS = ["run_updated", "gate_opened", "question_opened", "task_updated"];

const KIND_META: Record<NotificationKind, { label: string; badge: string }> = {
  t3code: { label: "T3 Code", badge: "border-signal/40 bg-signal/10 text-signal-text" },
  teams: { label: "Teams", badge: "border-status-warn/40 bg-status-warn-surface text-status-warn" },
  generic: { label: "Generic", badge: "border-border bg-muted text-muted-foreground" },
};

const STATUS_DOT: Record<string, string> = {
  delivered: "bg-status-ok",
  failed: "bg-status-fail",
  dead: "bg-status-fail",
  pending: "bg-status-warn",
  delivering: "bg-signal",
};

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "never";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusLabel(status: string | null | undefined): string {
  if (!status) return "No deliveries";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function defaultEventsForKind(kind: NotificationKind): string[] {
  if (kind === "t3code") return [...T3_PRESET_EVENTS];
  if (kind === "teams") return ["run_updated", "gate_opened"];
  return [...T3_PRESET_EVENTS];
}

function eventShortLabel(value: string): string {
  if (value === "*") return "All events";
  return EVENT_OPTIONS.find((option) => option.value === value)?.short ?? value;
}

function eventLabel(value: string): string {
  if (value === "*") return "All events";
  return EVENT_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

interface FormState {
  kind: NotificationKind;
  name: string;
  url: string;
  events: string[];
  wildcard: boolean;
  enabled: boolean;
  secret: string;
}

function emptyForm(kind: NotificationKind = "t3code"): FormState {
  return {
    kind,
    name: "",
    url: "",
    events: defaultEventsForKind(kind),
    wildcard: false,
    enabled: true,
    secret: "",
  };
}

export function NotificationsView({
  factoryId,
  factoryName,
  isSampleMode,
  authState,
  snapshotRevision,
  onNotice,
}: NotificationsViewProps) {
  const [subscriptions, setSubscriptions] = useState<NotificationSubscription[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<NotificationSubscription | null>(null);
  const [form, setForm] = useState<FormState>(() => emptyForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [revealedSecret, setRevealedSecret] = useState<{
    subscriptionName: string;
    secret: string;
  } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [logSubscription, setLogSubscription] = useState<NotificationSubscription | null>(null);
  const [logDeliveries, setLogDeliveries] = useState<NotificationDelivery[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);

  const nameId = useId();
  const urlId = useId();
  const secretId = useId();
  const kindId = useId();

  const factoryRole = factoryId ? authState?.factoryRoles?.[factoryId] : undefined;
  const authEnabled = Boolean(authState?.authEnabled);
  const canView = isSampleMode || !authEnabled || Boolean(factoryRole);
  const canMutate =
    isSampleMode ||
    !authEnabled ||
    factoryRole === "owner" ||
    factoryRole === "manager";

  const load = useCallback(async () => {
    if (!canView || !factoryId) {
      setSubscriptions([]);
      setLoading(false);
      return;
    }
    if (isSampleMode) {
      setSubscriptions(SAMPLE_NOTIFICATION_SUBSCRIPTIONS);
      setLoadError(null);
      setLoading(false);
      return;
    }
    try {
      const res = await api.listNotifications(factoryId);
      setSubscriptions(res.subscriptions ?? res.notifications ?? []);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [canView, factoryId, isSampleMode]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load, snapshotRevision]);

  useEffect(() => {
    setDialogOpen(false);
    setEditing(null);
    setRevealedSecret(null);
    setLogSubscription(null);
    setActionMessage({});
  }, [factoryId]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm("t3code"));
    setFormError(null);
    setDialogOpen(true);
  };

  const openEdit = (subscription: NotificationSubscription) => {
    setEditing(subscription);
    setForm({
      kind: subscription.kind,
      name: subscription.name,
      url: subscription.kind === "teams" ? "" : subscription.url,
      events: subscription.events.includes("*") ? defaultEventsForKind(subscription.kind) : subscription.events,
      wildcard: subscription.events.includes("*"),
      enabled: subscription.enabled,
      secret: "",
    });
    setFormError(null);
    setDialogOpen(true);
  };

  const notice = useCallback(
    (message: string) => {
      onNotice?.(message);
    },
    [onNotice],
  );

  const handleKindChange = (kind: NotificationKind) => {
    setForm((prev) => ({
      ...prev,
      kind,
      events: editing && editing.kind === kind ? prev.events : defaultEventsForKind(kind),
      wildcard: editing && editing.kind === kind ? prev.wildcard : false,
      secret: "",
    }));
  };

  const toggleEvent = (value: string) => {
    setForm((prev) => ({
      ...prev,
      events: prev.events.includes(value)
        ? prev.events.filter((event) => event !== value)
        : [...prev.events, value],
    }));
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    const name = form.name.trim();
    const url = form.url.trim();
    if (!name) {
      setFormError("Name is required.");
      return;
    }
    if (editing?.kind === "teams" && editing.kind === form.kind) {
      // Teams URL is redacted by the API; an empty field keeps the saved URL.
    } else if (!url) {
      setFormError("Webhook URL is required.");
      return;
    }
    const events = form.wildcard ? ["*"] : form.events;
    if (events.length === 0) {
      setFormError("Select at least one event.");
      return;
    }
    if (isSampleMode) {
      const message = SAMPLE_MODE_WRITE_NOTICE;
      setFormError(message);
      notice(message);
      return;
    }
    if (!factoryId) return;

    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        const patch: NotificationUpdateRequest = {
          name,
          events,
          enabled: form.enabled,
        };
        const teamsUrlKept =
          editing.kind === "teams" && form.kind === "teams" && !url;
        if (!teamsUrlKept) patch.url = url;
        if (form.kind !== "teams" && form.secret.trim()) patch.secret = form.secret.trim();
        const res = await api.updateNotification(factoryId, editing.id, patch);
        setDialogOpen(false);
        setEditing(null);
        if (res.secret) {
          setRevealedSecret({ subscriptionName: res.subscription.name, secret: res.secret });
        }
        notice(`Updated ${res.subscription.name}.`);
        await load();
      } else {
        const body = {
          kind: form.kind,
          name,
          url,
          events,
          enabled: form.enabled,
          ...(form.kind !== "teams" && form.secret.trim() ? { secret: form.secret.trim() } : {}),
        };
        const res = await api.createNotification(factoryId, body);
        setDialogOpen(false);
        if (res.secret) {
          setRevealedSecret({ subscriptionName: res.subscription.name, secret: res.secret });
        }
        notice(`Added ${res.subscription.name}.`);
        await load();
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (subscription: NotificationSubscription) => {
    if (isSampleMode) {
      notice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    if (!factoryId || !canMutate) return;
    setBusyId(subscription.id);
    try {
      const res = await api.updateNotification(factoryId, subscription.id, {
        enabled: !subscription.enabled,
      });
      setSubscriptions((prev) =>
        prev.map((row) => (row.id === res.subscription.id ? { ...row, ...res.subscription } : row)),
      );
      notice(`${res.subscription.name} ${res.subscription.enabled ? "enabled" : "disabled"}.`);
      await load();
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRotate = async (subscription: NotificationSubscription) => {
    if (isSampleMode) {
      notice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    if (!factoryId || !canMutate) return;
    setBusyId(subscription.id);
    try {
      const res = await api.updateNotification(factoryId, subscription.id, { rotateSecret: true });
      if (res.secret) {
        setRevealedSecret({ subscriptionName: res.subscription.name, secret: res.secret });
      }
      notice(`Rotated signing secret for ${res.subscription.name}.`);
      await load();
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (subscription: NotificationSubscription) => {
    if (isSampleMode) {
      notice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    if (!factoryId || !canMutate) return;
    setBusyId(subscription.id);
    try {
      await api.deleteNotification(factoryId, subscription.id);
      setSubscriptions((prev) => prev.filter((row) => row.id !== subscription.id));
      if (logSubscription?.id === subscription.id) setLogSubscription(null);
      notice(`Deleted ${subscription.name}.`);
      await load();
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const loadDeliveries = useCallback(
    async (subscription: NotificationSubscription) => {
      if (isSampleMode) {
        setLogDeliveries(SAMPLE_NOTIFICATION_DELIVERIES[subscription.id] ?? []);
        return;
      }
      if (!factoryId) return;
      setLogLoading(true);
      try {
        const res = await api.listNotificationDeliveries(factoryId, subscription.id, 20);
        setLogDeliveries(res.deliveries);
        setLogError(null);
      } catch (err) {
        setLogError(err instanceof Error ? err.message : String(err));
      } finally {
        setLogLoading(false);
      }
    },
    [factoryId, isSampleMode],
  );

  const openLog = (subscription: NotificationSubscription) => {
    setLogSubscription(subscription);
    setLogDeliveries([]);
    setLogError(null);
    void loadDeliveries(subscription);
  };

  const handleSendTest = async (subscription: NotificationSubscription) => {
    if (isSampleMode) {
      notice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    if (!factoryId || !canMutate) return;
    setBusyId(subscription.id);
    try {
      const res = await api.testNotification(factoryId, subscription.id);
      const status = res.delivery.status;
      const message = `Test delivery ${status}${
        res.delivery.httpStatus ? ` (HTTP ${res.delivery.httpStatus})` : ""
      }.`;
      setActionMessage((prev) => ({ ...prev, [subscription.id]: message }));
      notice(message);
      await load();
      if (logSubscription?.id === subscription.id) await loadDeliveries(subscription);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setActionMessage((prev) => ({ ...prev, [subscription.id]: message }));
      notice(message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReplay = async (delivery: NotificationDelivery) => {
    if (isSampleMode) {
      notice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    if (!canMutate) return;
    setReplayingId(delivery.id);
    try {
      await api.replayNotificationDelivery(delivery.id);
      notice("Delivery replayed.");
      if (logSubscription) await loadDeliveries(logSubscription);
      await load();
    } catch (err) {
      setLogError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplayingId(null);
    }
  };

  const copySecret = async () => {
    if (!revealedSecret) return;
    try {
      await navigator.clipboard.writeText(revealedSecret.secret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 1500);
    } catch {
      setCopiedSecret(false);
    }
  };

  const visibleSubscriptions = useMemo(
    () => (isSampleMode ? subscriptions : subscriptions),
    [isSampleMode, subscriptions],
  );

  if (!canView) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-3xl p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
          <div className="rounded-md border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <Lock className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="space-y-1.5">
                <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                  Factory access required
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Notifications are scoped to a Factory you belong to. Ask a Factory owner for an
                  invitation or choose an accessible Factory.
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
      <div className="mx-auto max-w-4xl space-y-6 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2.5 font-display text-[32px] leading-none tracking-wide text-foreground">
              <Bell className="h-5 w-5 text-signal-text" aria-hidden />
              Notifications
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="font-mono text-[11px]" data-testid="factory-context">
                {factoryName ?? factoryId ?? "No Factory"}
              </Badge>
              {!canMutate && (
                <span className="font-mono text-[11px] text-muted-foreground">Read-only</span>
              )}
            </div>
          </div>
          {canMutate && (
            <Button variant="signal" size="sm" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              Add destination
            </Button>
          )}
        </div>

        {loadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-fail/50 bg-status-fail-surface px-4 py-3 font-mono text-xs text-status-fail"
          >
            <span>{loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            Loading destinations…
          </div>
        ) : visibleSubscriptions.length === 0 ? (
          <section className="rounded-md border border-border bg-card p-6 text-center">
            <p className="font-mono text-sm text-foreground">No destinations</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Push signed events to T3 Code, Teams, or any HTTPS endpoint.
            </p>
            {canMutate && (
              <Button variant="signal" size="sm" className="mt-4" onClick={openCreate}>
                <Plus className="h-3.5 w-3.5" aria-hidden />
                Add destination
              </Button>
            )}
          </section>
        ) : (
          <ul className="space-y-2.5" aria-label="Notification destinations">
            {visibleSubscriptions.map((subscription) => {
              const meta = KIND_META[subscription.kind] ?? KIND_META.generic;
              const summary = subscription.deliverySummary;
              const last = subscription.lastDelivery;
              const busy = busyId === subscription.id;
              const status = last?.status ?? null;
              const eventChips = subscription.events.includes("*")
                ? ["*"]
                : subscription.events.slice(0, 2);
              const extraEvents = subscription.events.includes("*")
                ? 0
                : Math.max(0, subscription.events.length - eventChips.length);
              return (
                <li
                  key={subscription.id}
                  data-subscription-id={subscription.id}
                  className="rounded-md border border-border bg-card p-3.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono text-sm font-medium text-foreground">
                          {subscription.name}
                        </span>
                        <Badge variant="outline" className={cn("font-mono text-[10px]", meta.badge)}>
                          {meta.label}
                        </Badge>
                        {canMutate ? (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={subscription.enabled}
                            aria-label={`Toggle ${subscription.name}`}
                            disabled={busy}
                            onClick={() => void handleToggleEnabled(subscription)}
                            className={cn(
                              "inline-flex h-4 w-7 items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal/50 disabled:opacity-50",
                              subscription.enabled
                                ? "border-signal bg-signal/70"
                                : "border-border bg-muted",
                            )}
                          >
                            <span
                              className={cn(
                                "ml-0.5 size-2.5 rounded-full bg-background transition-transform",
                                subscription.enabled && "translate-x-3",
                              )}
                            />
                            <span className="sr-only">
                              {subscription.enabled ? "Enabled" : "Disabled"}
                            </span>
                          </button>
                        ) : (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {subscription.enabled ? "Enabled" : "Disabled"}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        {eventChips.map((value) => (
                          <Badge
                            key={value}
                            variant="secondary"
                            className="h-4 px-1.5 font-mono text-[10px]"
                            title={eventLabel(value)}
                          >
                            {eventShortLabel(value)}
                          </Badge>
                        ))}
                        {extraEvents > 0 && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            +{extraEvents}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={cn(
                              "size-1.5 rounded-full",
                              status ? STATUS_DOT[status] ?? "bg-muted-foreground" : "bg-muted-foreground/50",
                            )}
                            aria-label={`Last delivery: ${status ?? "none"}`}
                          />
                          {statusLabel(status)}
                          {last?.httpStatus ? ` · HTTP ${last.httpStatus}` : ""}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" aria-hidden />
                          {relativeTime(last?.createdAt)}
                        </span>
                        {summary && summary.total > 0 && (
                          <span className="text-muted-foreground/80">
                            {summary.delivered} ok{summary.failed > 0 ? ` · ${summary.failed} failed` : ""}
                            {summary.dead > 0 ? ` · ${summary.dead} dead` : ""}
                          </span>
                        )}
                      </div>
                      {actionMessage[subscription.id] && (
                        <p className="font-mono text-[11px] text-muted-foreground" role="status">
                          {actionMessage[subscription.id]}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {canMutate && (
                        <>
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={() => openEdit(subscription)}
                          >
                            <Pencil className="h-3 w-3" aria-hidden />
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={() => void handleSendTest(subscription)}
                          >
                            {busy ? (
                              <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                            ) : (
                              <Send className="h-3 w-3" aria-hidden />
                            )}
                            Send test
                          </Button>
                        </>
                      )}
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => openLog(subscription)}
                      >
                        <ScrollText className="h-3 w-3" aria-hidden />
                        Delivery log
                      </Button>
                      {canMutate && subscription.kind !== "teams" && (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleRotate(subscription)}
                        >
                          <KeyRound className="h-3 w-3" aria-hidden />
                          Rotate secret
                        </Button>
                      )}
                      {canMutate && (
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          className="text-status-fail hover:bg-status-fail-surface"
                          onClick={() => void handleDelete(subscription)}
                        >
                          <Trash2 className="h-3 w-3" aria-hidden />
                          Delete
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Add / Edit destination */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit destination" : "Add destination"}</DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {editing
                ? "Update where events are delivered and which events match."
                : "Choose a destination kind and paste its webhook URL."}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(event) => void handleSave(event)} className="space-y-3.5">
            <div className="space-y-1">
              <label htmlFor={kindId} className="block font-mono text-[11px] text-muted-foreground">
                Destination kind
              </label>
              <select
                id={kindId}
                value={form.kind}
                disabled={Boolean(editing)}
                onChange={(event) => handleKindChange(event.target.value as NotificationKind)}
                className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus-visible:border-signal disabled:opacity-60"
              >
                <option value="t3code">T3 Code</option>
                <option value="teams">Teams</option>
                <option value="generic">Generic</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor={nameId} className="block font-mono text-[11px] text-muted-foreground">
                Name
              </label>
              <Input
                id={nameId}
                value={form.name}
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                placeholder="Coordinator wake"
                required
              />
            </div>

            <div className="space-y-1">
              <label htmlFor={urlId} className="block font-mono text-[11px] text-muted-foreground">
                {form.kind === "t3code"
                  ? "T3 webhook URL"
                  : form.kind === "teams"
                    ? "Teams workflow webhook URL"
                    : "Webhook URL"}
              </label>
              <Input
                id={urlId}
                type="url"
                value={form.url}
                onChange={(event) => setForm((prev) => ({ ...prev, url: event.target.value }))}
                placeholder={
                  editing?.kind === "teams" && form.kind === "teams"
                    ? "Leave blank to keep the saved URL"
                    : "https://…"
                }
                required={!(editing?.kind === "teams" && form.kind === "teams")}
              />
            </div>

            {form.kind !== "teams" && (
              <div className="space-y-1">
                <label htmlFor={secretId} className="block font-mono text-[11px] text-muted-foreground">
                  Signing secret (optional)
                </label>
                <Input
                  id={secretId}
                  type="password"
                  autoComplete="off"
                  value={form.secret}
                  onChange={(event) => setForm((prev) => ({ ...prev, secret: event.target.value }))}
                  placeholder={editing ? "Leave blank to keep current secret" : "Generated if blank"}
                />
                <p className="text-[11px] text-muted-foreground">
                  {form.kind === "t3code"
                    ? "A signing secret is generated on save and shown once."
                    : "Leave blank to let the server generate a secret shown once."}
                </p>
              </div>
            )}

            <fieldset className="space-y-1.5">
              <legend className="font-mono text-[11px] text-muted-foreground">Events</legend>
              <label className="flex items-center gap-2 font-mono text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={form.wildcard}
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, wildcard: event.target.checked }))
                  }
                />
                All events (*)
              </label>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {EVENT_OPTIONS.map((option) => (
                  <label
                    key={option.value}
                    className={cn(
                      "flex items-center gap-2 font-mono text-[11px] text-foreground",
                      form.wildcard && "opacity-50",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={form.wildcard || form.events.includes(option.value)}
                      disabled={form.wildcard}
                      onChange={() => toggleEvent(option.value)}
                    />
                    {option.label}
                  </label>
                ))}
              </div>
            </fieldset>

            <label className="flex items-center gap-2 font-mono text-xs text-foreground">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, enabled: event.target.checked }))
                }
              />
              Enabled
            </label>

            {form.kind === "t3code" && (
              <div className="rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                <div className="text-foreground">T3 Code setup</div>
                <ol className="mt-1 list-decimal space-y-0.5 pl-4">
                  <li>Create a webhook scheduled task in T3 Code bound to the coordinator thread.</li>
                  <li>Paste its webhook URL above.</li>
                  <li>
                    Signature header <code className="text-foreground">X-DeepFactory-Signature</code>,
                    prefix <code className="text-foreground">sha256=</code>, encoding{" "}
                    <code className="text-foreground">hex</code>.
                  </li>
                  <li>
                    Filter body on <code className="text-foreground">type</code>; dedupe on{" "}
                    <code className="text-foreground">{"{{body.id}}"}</code>.
                  </li>
                </ol>
              </div>
            )}
            {form.kind === "teams" && (
              <p className="font-mono text-[11px] text-muted-foreground">
                The Teams workflow URL is a bearer secret and is redacted after saving.
              </p>
            )}

            {formError && (
              <p role="alert" className="font-mono text-xs text-status-fail">
                {formError}
              </p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDialogOpen(false)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button type="submit" variant="signal" size="sm" disabled={saving}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Reveal-once signing secret */}
      <Dialog
        open={Boolean(revealedSecret)}
        onOpenChange={(open) => {
          if (!open) setRevealedSecret(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Signing secret</DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Shown once for {revealedSecret?.subscriptionName}. Copy it now — it won’t be shown
              again.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 p-2">
            <code
              className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground"
              data-testid="revealed-secret"
            >
              {revealedSecret?.secret}
            </code>
            <Button type="button" variant="outline" size="xs" onClick={() => void copySecret()}>
              {copiedSecret ? (
                <Check className="h-3 w-3 text-status-ok" aria-hidden />
              ) : (
                <Copy className="h-3 w-3" aria-hidden />
              )}
              Copy secret
            </Button>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRevealedSecret(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delivery log */}
      <Dialog
        open={Boolean(logSubscription)}
        onOpenChange={(open) => {
          if (!open) setLogSubscription(null);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Delivery log</DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {logSubscription?.name} · last 20 attempts
            </DialogDescription>
          </DialogHeader>
          {logError && (
            <p role="alert" className="font-mono text-xs text-status-fail">
              {logError}
            </p>
          )}
          {logLoading ? (
            <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              Loading deliveries…
            </div>
          ) : logDeliveries.length === 0 ? (
            <p className="font-mono text-xs text-muted-foreground">No deliveries yet.</p>
          ) : (
            <ul className="space-y-2" aria-label="Delivery log entries">
              {logDeliveries.map((delivery) => (
                <li
                  key={delivery.id}
                  className="rounded-md border border-border bg-card p-2.5 font-mono text-[11px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-foreground">
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          STATUS_DOT[delivery.status] ?? "bg-muted-foreground",
                        )}
                        aria-label={`Status: ${delivery.status}`}
                      />
                      {delivery.eventType}
                      <span className="text-muted-foreground">
                        · attempt #{delivery.attempt}
                        {delivery.httpStatus ? ` · HTTP ${delivery.httpStatus}` : ""}
                      </span>
                    </span>
                    <span className="text-muted-foreground">
                      {formatTimestamp(delivery.createdAt)}
                    </span>
                  </div>
                  {delivery.error && (
                    <p className="mt-1 break-words text-status-fail" title={delivery.error}>
                      {delivery.error.length > 180
                        ? `${delivery.error.slice(0, 177)}...`
                        : delivery.error}
                    </p>
                  )}
                  <div className="mt-1.5 flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      {statusLabel(delivery.status)}
                      {delivery.responseMs != null ? ` · ${delivery.responseMs}ms` : ""}
                    </span>
                    {canMutate && (delivery.status === "failed" || delivery.status === "dead") && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={replayingId === delivery.id}
                        onClick={() => void handleReplay(delivery)}
                      >
                        {replayingId === delivery.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                        ) : (
                          <RefreshCw className="h-3 w-3" aria-hidden />
                        )}
                        Replay
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setLogSubscription(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
