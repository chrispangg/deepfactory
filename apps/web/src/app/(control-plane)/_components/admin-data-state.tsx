import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export function AdminDataState({
  error,
  onRetry,
}: {
  error: string | null;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <div role="alert" className="mx-auto max-w-5xl space-y-3 p-6 text-sm">
        <p className="text-rose-300">Couldn&apos;t load this page. {error}</p>
        <Button size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-center gap-2 p-12 text-sm text-zinc-400">
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading
    </div>
  );
}
