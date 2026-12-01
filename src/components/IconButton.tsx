//! Icon button (library primitive) — Stage 13.
//!
//! The canonical icon-only control, an adapter over `ui/button`
//! (ghost variant, icon sizes). `label` is required: it becomes
//! `aria-label` and the custom `<Tooltip>` label. Native HTML `title`
//! is intentionally omitted so OS browser tooltips never double-render
//! on top of the custom Portal tooltip (#29).

import type { ButtonHTMLAttributes, ReactNode } from "react";

import { Button } from "./ui/button";
import Tooltip from "./Tooltip";

export interface IconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "children" | "title"
> {
  /** Accessible name (required): aria-label + custom Tooltip label. */
  label: string;
  size?: "sm" | "md" | "lg";
  /** Error tone on hover/focus only (never idle colour). */
  danger?: boolean;
  /** Portal the tooltip to `document.body` (use inside scroll containers). */
  tooltipPortal?: boolean;
  /** Preferred side for the custom tooltip bubble. */
  tooltipSide?: "top" | "bottom" | "right";
  /** Horizontal alignment for top/bottom tooltip bubbles. */
  tooltipAlign?: "center" | "start" | "end";
  children: ReactNode;
}

const SIZE = { sm: "icon-sm", md: "icon", lg: "icon-lg" } as const;

export default function IconButton({
  label,
  size = "md",
  danger = false,
  tooltipPortal = false,
  tooltipSide = "bottom",
  tooltipAlign = "center",
  className = "",
  children,
  type = "button",
  ...rest
}: IconButtonProps) {
  const classes = [
    danger ? "hover:text-destructive focus-visible:text-destructive" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <Tooltip
      label={label}
      portal={tooltipPortal}
      side={tooltipSide}
      align={tooltipAlign}
    >
      <Button
        type={type}
        variant="ghost"
        size={SIZE[size]}
        className={classes}
        aria-label={label}
        {...rest}
        title={undefined}
      >
        {children}
      </Button>
    </Tooltip>
  );
}
