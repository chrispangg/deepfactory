import { cn } from "@/lib/utils";

/** 8x8 pixel factory mark matching `apps/site/src/favicon.svg`. */
export function BrandMark({
  size = 20,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 8 8"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={cn("shrink-0 rounded-[2px]", className)}
    >
      <path fill="#0a0a0a" d="M0 0h8v8H0z" />
      <path fill="#f5f5f5" d="M3 1h2v1h1v1h1v1H1V3h1V2h1z" />
      <path fill="#ff4b2b" d="M3 5h2v1H3z" />
    </svg>
  );
}
