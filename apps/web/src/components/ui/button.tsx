import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { Slot } from "radix-ui"

const buttonVariants = cva(
  // `transition-all` would also fade visibility, so a button shown again could not take focus at once.
  "group/button inline-flex shrink-0 items-center justify-center rounded-control border border-transparent bg-clip-padding font-mono text-body font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-signal focus-visible:ring-2 focus-visible:ring-signal/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/30 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-signal hover:text-signal-foreground",
        signal:
          "border-signal bg-signal text-signal-foreground hover:border-primary hover:bg-primary hover:text-primary-foreground",
        outline:
          "border-border bg-transparent text-foreground hover:border-foreground hover:bg-muted aria-expanded:border-foreground aria-expanded:bg-muted",
        secondary:
          "border-border bg-secondary text-secondary-foreground hover:bg-accent aria-expanded:bg-secondary",
        ghost:
          "text-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
        destructive:
          "border-status-fail/40 bg-status-fail-surface text-status-fail hover:bg-status-fail hover:text-background focus-visible:border-destructive focus-visible:ring-destructive/30",
        link: "text-signal-text underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-[var(--df-control-h)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-[var(--df-control-h-xs)] gap-1 rounded-control px-2 text-meta has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-[var(--df-control-h-sm)] gap-1 rounded-control px-2.5 text-meta has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-[var(--df-control-h-lg)] gap-1.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-[var(--df-control-h)]",
        "icon-xs": "size-[var(--df-control-h-xs)] rounded-control [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-[var(--df-control-h-sm)] rounded-control",
        "icon-lg": "size-[var(--df-control-h-lg)]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
