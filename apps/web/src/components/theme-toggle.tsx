"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Switches between DeepFactory's dark default and light paper mode across Control Plane and /docs. */
export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const isLight = mounted && resolvedTheme === "light";
  const nextLabel = isLight ? "Switch to dark mode" : "Switch to light mode";

  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={nextLabel}
      title={nextLabel}
      onClick={() => setTheme(isLight ? "dark" : "light")}
      className={cn("text-muted-foreground hover:text-foreground", className)}
    >
      {isLight ? <Moon className="size-4" aria-hidden /> : <Sun className="size-4" aria-hidden />}
    </Button>
  );
}
