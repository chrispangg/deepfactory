"use client";

import {
  CheckCircle2,
  Clock,
  Inbox,
  RotateCcw,
  Send,
  ShieldAlert,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { EnrichedGate } from "@/types/api";

interface GateInboxProps {
  gates: EnrichedGate[];
  showAll: boolean;
  onToggleShowAll: (all: boolean) => void;
  onRespondGate: (gateId: string, answer: string, note?: string) => Promise<void>;
  onInspectTask: (taskId: string, stageName?: string) => void;
  submittingGateId: string | null;
}

export function GateInbox({
  gates,
  showAll,
  onToggleShowAll,
  onRespondGate,
  onInspectTask,
  submittingGateId,
}: GateInboxProps) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-zinc-100">Approvals</h2>
          <p className="text-xs text-zinc-400">
            Sandboxes checkpoint to ArtifactStore and release immediately while waiting on human
            decisions.
          </p>
        </div>
        <div className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 p-1">
          <Button
            size="sm"
            variant={!showAll ? "secondary" : "ghost"}
            className="h-7 px-3 text-xs"
            onClick={() => onToggleShowAll(false)}
          >
            Open Only
          </Button>
          <Button
            size="sm"
            variant={showAll ? "secondary" : "ghost"}
            className="h-7 px-3 text-xs"
            onClick={() => onToggleShowAll(true)}
          >
            All History
          </Button>
        </div>
      </div>

      {gates.length === 0 ? (
        <Card className="border-dashed border-zinc-800 bg-zinc-950/60">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <Inbox className="mb-3 h-9 w-9 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-200">
              {showAll ? "No approvals recorded yet" : "Nothing is waiting for approval"}
            </p>
            <p className="mt-1 max-w-sm text-xs text-zinc-500">
              Launch a Blueprint task that hits a gate (such as a database schema migration) to
              review and steer execution here.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {gates.map(({ gate, taskPrompt, stageOutput }) => {
            const isOpen = gate.status === "open";
            const isBusy = submittingGateId === gate.id;
            const note = notes[gate.id] ?? "";
            const custom = customAnswers[gate.id] ?? "";

            return (
              <Card
                key={gate.id}
                className={
                  isOpen
                    ? "border-amber-500/45 bg-zinc-950 shadow-[0_0_24px_-8px_rgba(251,191,36,0.3)]"
                    : "border-zinc-800 bg-zinc-950/70"
                }
              >
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        {isOpen ? (
                          <ShieldAlert className="h-4 w-4 text-amber-400" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        )}
                        <CardTitle className="font-mono text-sm text-zinc-100">
                          {gate.gateName}
                        </CardTitle>
                        <Badge
                          variant="outline"
                          className={`font-mono text-[10px] ${
                            isOpen
                              ? "border-amber-400/50 bg-amber-400/10 text-amber-300"
                              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          }`}
                        >
                          {gate.status}
                        </Badge>
                      </div>
                      <CardDescription className="text-xs text-zinc-400">
                        Task{" "}
                        <button
                          type="button"
                          className="font-mono text-zinc-200 underline decoration-zinc-700 underline-offset-2 hover:text-white"
                          onClick={() => onInspectTask(gate.taskId, gate.stageName)}
                        >
                          {gate.taskId}
                        </button>{" "}
                        · Stage <span className="font-mono text-zinc-300">{gate.stageName}</span> ·{" "}
                        {taskPrompt}
                      </CardDescription>
                    </div>
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500">
                      <Clock className="h-3 w-3" />
                      {gate.id}
                    </span>
                  </div>
                </CardHeader>

                <CardContent className="space-y-3.5">
                  <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 space-y-1.5">
                    <p className="text-xs font-medium text-zinc-200">{gate.prompt}</p>
                    <p className="font-mono text-[11px] text-zinc-400">
                      Expected outputs: {gate.expectedOutputs}
                    </p>
                  </div>

                  {stageOutput && (
                    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950 p-3">
                      <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                        Produced Stage Summary
                      </div>
                      <p className="font-mono text-xs text-zinc-300">{stageOutput}</p>
                    </div>
                  )}

                  {isOpen ? (
                    <div className="space-y-3 pt-1">
                      <Textarea
                        value={note}
                        onChange={(e) =>
                          setNotes((prev) => ({ ...prev, [gate.id]: e.target.value }))
                        }
                        placeholder="Add review notes or revision instructions for the worker..."
                        className="min-h-[72px] bg-zinc-900/80 text-xs"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            disabled={isBusy}
                            className="bg-emerald-600 text-white hover:bg-emerald-500"
                            onClick={async () => {
                              await onRespondGate(gate.id, "approved", note);
                              setNotes((prev) => ({ ...prev, [gate.id]: "" }));
                            }}
                          >
                            <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                            Approve &amp; Resume
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            className="border-amber-500/40 text-amber-200 hover:bg-amber-500/15"
                            onClick={async () => {
                              await onRespondGate(gate.id, "revise", note);
                              setNotes((prev) => ({ ...prev, [gate.id]: "" }));
                            }}
                          >
                            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                            Request Revision
                          </Button>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <Input
                            value={custom}
                            onChange={(e) =>
                              setCustomAnswers((prev) => ({ ...prev, [gate.id]: e.target.value }))
                            }
                            placeholder="Custom answer..."
                            className="h-8 w-40 bg-zinc-900 text-xs"
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isBusy || !custom.trim()}
                            onClick={async () => {
                              await onRespondGate(gate.id, custom.trim(), note);
                              setCustomAnswers((prev) => ({ ...prev, [gate.id]: "" }));
                              setNotes((prev) => ({ ...prev, [gate.id]: "" }));
                            }}
                          >
                            <Send className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-200">
                      <span className="font-mono font-semibold">Answer: {gate.responseAnswer}</span>
                      {gate.responseNote && (
                        <span className="text-zinc-300">— {gate.responseNote}</span>
                      )}
                      {gate.answeredBy && (
                        <span className="ml-auto font-mono text-[10px] text-zinc-400">
                          by {gate.answeredBy}
                        </span>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
