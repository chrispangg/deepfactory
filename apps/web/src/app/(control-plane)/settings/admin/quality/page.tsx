import { ArrowRight, Award, BarChart3, FileCheck2, FlaskConical, LineChart } from "lucide-react";
import Link from "next/link";
import { ADMIN_ROUTES } from "@/lib/control-plane-routes";

const DESTINATIONS = [
  {
    href: ADMIN_ROUTES.scores,
    icon: Award,
    title: "Quality scores",
    kicker: "Did a single run meet the rubric?",
    description:
      "Post-run scorer evaluations, pass rates, and judge rationales across stages, workers, and whole tasks.",
    action: "Open scores",
  },
  {
    href: ADMIN_ROUTES.benchmarks,
    icon: FlaskConical,
    title: "Benchmarks",
    kicker: "Which configuration performs best?",
    description:
      "Compare models, agents, and worker settings across repeatable task suites before changing factory defaults.",
    action: "Open benchmarks",
  },
  {
    href: ADMIN_ROUTES.analytics,
    icon: BarChart3,
    title: "Spend & activity",
    kicker: "What did the factory cost and receive?",
    description:
      "Token and USD spend by worker, model, and day, plus recent webhook deliveries at a glance.",
    action: "Open analytics",
  },
] as const;

export default function QualityOverviewPage() {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-8 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <div>
          <h1 className="font-display text-[32px] leading-none tracking-wide text-foreground">
            Quality &amp; spend
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Three different questions about finished work. Pick the view that matches what you
            need to decide.
          </p>
        </div>

        <div className="grid gap-3 lg:grid-cols-3">
          {DESTINATIONS.map(({ href, icon: Icon, title, kicker, description, action }) => (
            <Link
              key={href}
              href={href}
              className="group flex flex-col rounded-md border border-border bg-card p-4 transition-colors outline-none hover:border-signal focus-visible:ring-2 focus-visible:ring-signal"
            >
              <span className="flex size-8 items-center justify-center rounded-md border border-border bg-secondary text-muted-foreground transition-colors group-hover:border-signal group-hover:text-signal-text">
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="mt-3 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                {kicker}
              </span>
              <span className="mt-1 flex items-center gap-1.5 font-display text-2xl leading-none tracking-wide text-foreground">
                {title}
                <ArrowRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-signal-text" aria-hidden />
              </span>
              <span className="mt-2.5 flex-1 text-xs leading-relaxed text-muted-foreground">
                {description}
              </span>
              <span className="mt-4 inline-flex items-center gap-1.5 font-mono text-xs font-medium text-signal-text">
                {action}
              </span>
            </Link>
          ))}
        </div>

        <section className="rounded-md border border-border bg-muted/40 p-4">
          <h2 className="font-mono text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            How they fit together
          </h2>
          <ol className="mt-3 grid gap-3 text-xs text-muted-foreground sm:grid-cols-3">
            <li className="flex items-start gap-2.5">
              <FileCheck2 className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
              <span>
                <span className="font-medium text-foreground">Scores</span> check one finished run or
                task against its scorer rubric.
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <LineChart className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
              <span>
                <span className="font-medium text-foreground">Benchmarks</span> replay the same tasks
                across configurations so you can compare them.
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <BarChart3 className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
              <span>
                <span className="font-medium text-foreground">Spend &amp; activity</span> shows what
                ran, what it cost, and which webhooks arrived.
              </span>
            </li>
          </ol>
        </section>
      </div>
    </div>
  );
}
