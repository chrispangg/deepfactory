import Link from "next/link";

/** Shown only in the public demo, which `demo/build.ts` makes. */
export function DemoBar() {
  return (
    <div
      role="region"
      aria-label="Demo"
      className="flex shrink-0 items-center gap-x-4 bg-emerald-500 px-3 py-1.5 text-[13px] text-zinc-950 sm:px-4"
    >
      <p className="mr-auto">
        <strong className="font-semibold">Demo.</strong>{" "}
        {`It replays ${process.env.NEXT_PUBLIC_DEMO_AGENT}`}
        <span className="hidden sm:inline"> at work on a practice shop. Nothing leaves your browser</span>.
      </p>
      <button
        type="button"
        className="shrink-0 underline underline-offset-4"
        onClick={() => window.dispatchEvent(new Event("demo:start-over"))}
      >
        Start over
      </button>
      {/* Leaves the frame when another page embeds the demo. */}
      <Link
        href="/docs/quickstart"
        target="_top"
        className="shrink-0 font-semibold underline underline-offset-4"
      >
        Install
      </Link>
    </div>
  );
}
