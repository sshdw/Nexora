/* ============================================================
   LINEAGE — shadcn/ui "popover" (MIT), Stage 13 upgraded.
   Portal-rendered, origin-aware (`--radix-popover-content-transform-origin`),
   interruptible CSS transitions (`160ms --ease-out` enter, `120ms --ease-out`
   exit, `0ms` when `instant` is set for `/` and `@` menus), and non-scaling
   `PopoverAnchor` support so trigger `:active scale(0.97)` never wobbles
   the popover (#31).
   ============================================================ */
import * as React from "react";
import { cn } from "@/lib/utils";
import { Popover as PopoverPrimitive } from "radix-ui";

function Popover({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

interface PopoverContentProps
  extends React.ComponentProps<typeof PopoverPrimitive.Content> {
  /** Zero-duration instant open/close for 100+/day keyboard menus (/, @). */
  instant?: boolean;
}

function PopoverContent({
  className,
  align = "center",
  sideOffset = 6,
  updatePositionStrategy = "always",
  instant = false,
  ...props
}: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        data-instant={instant ? "true" : undefined}
        align={align}
        sideOffset={sideOffset}
        updatePositionStrategy={updatePositionStrategy}
        className={cn(
          "z-[var(--nex-sys-z-popover)] flex origin-(--radix-popover-content-transform-origin) flex-col gap-2.5 rounded-xl border border-border bg-popover p-1.5 text-sm text-popover-foreground shadow-[var(--nex-sys-elevation-level1)] outline-none",
          className
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

function PopoverAnchor({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />;
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="popover-header"
      className={cn("flex flex-col gap-0.5 text-sm", className)}
      {...props}
    />
  );
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return (
    <div
      data-slot="popover-title"
      className={cn("font-medium", className)}
      {...props}
    />
  );
}

function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="popover-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
};
