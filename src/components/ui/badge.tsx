import * as React from "react";
import { cn } from "@/lib/utils";

interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: "default" | "success" | "warning" | "danger" | "info";
}

function Badge({ className, variant = "default", ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex min-h-[22px] shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wide",
        {
          "border-[#dce3ed] bg-[#f0f3f7] text-[#526178]": variant === "default",
          "border-[#bedfcd] bg-[#e9f6ef] text-[#11633e]": variant === "success",
          "border-[#efdca7] bg-[#fff6dd] text-[#865400]": variant === "warning",
          "border-[#ecc4ca] bg-[#fff0f1] text-[#b32432]": variant === "danger",
          "border-[#c8dcff] bg-[#e9f1ff] text-[#1852ba]": variant === "info",
        },
        className
      )}
      {...props}
    />
  );
}

export { Badge };
