import Link from "next/link";

/** Shown only in the public demo, which `demo/build.ts` makes. */
export function DemoBar() {
  return (
    <div
      role="region"
      aria-label="Demo"
      className="flex shrink-0 items-center gap-x-4 border-b border-border bg-primary px-3 py-1.5 font-mono text-xs text-primary-foreground sm:px-4"
    >
      <p className="mr-auto flex items-center gap-2">
        <span aria-hidden className="inline-block size-2 shrink-0 bg-signal" />
        <span>
          <strong className="font-semibold">Demo.</strong>{" "}
          {`It replays ${process.env.NEXT_PUBLIC_DEMO_AGENT}`}
          <span className="hidden sm:inline">
            {" "}
            at work on a practice shop. Nothing leaves your browser
          </span>
          .
        </span>
      </p>
      <button
        type="button"
        className="shrink-0 underline underline-offset-4 hover:text-signal"
        onClick={() => window.dispatchEvent(new Event("demo:start-over"))}
      >
        Start over
      </button>
      {/* Leaves the frame when another page embeds the demo. */}
      <Link
        href="/docs/quickstart"
        target="_top"
        className="shrink-0 font-semibold underline underline-offset-4 hover:text-signal"
      >
        Install
      </Link>
    </div>
  );
}
