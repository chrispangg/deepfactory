import { ExternalLink } from "lucide-react";
import Link from "next/link";
import type { RunScenario } from "../utils/workbench-model";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-[10px] tracking-wide text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="mt-1 truncate font-mono text-xs text-foreground" title={value}>
        {value}
      </dd>
    </div>
  );
}

export function AdvancedDetails({ scenario }: { scenario: RunScenario }) {
  const { advanced } = scenario;
  return (
    <section
      aria-label="Advanced details"
      className="rounded-md border border-border bg-card px-4 py-3"
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-mono text-xs font-semibold text-foreground">Advanced details</h2>
        <span className="font-mono text-[10px] text-muted-foreground">
          Hidden in the simple view · prototype data
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
        <Field label="Run ID" value={advanced.runId} />
        <Field label="Step" value={advanced.step} />
        <Field label="Started" value={advanced.startedAt} />
        <Field label="Sandbox" value={advanced.sandbox} />
        <Field label="Sessions" value={advanced.sessions.join(" · ")} />
        <Field label="Factory source" value={advanced.factorySource} />
        <Field label="Tokens" value={advanced.tokens} />
        <Field label="Cost" value={advanced.cost} />
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <Link
          href={advanced.factoryHref}
          className="inline-flex items-center gap-1.5 font-mono text-xs text-signal-text underline-offset-4 hover:underline"
        >
          Open factory files
          <ExternalLink className="size-3" aria-hidden />
        </Link>
        <span className="font-mono text-[10px] text-muted-foreground">
          Same Blueprint and factory files as the chat&apos;s Blueprint / Factory panels.
        </span>
      </div>
    </section>
  );
}
