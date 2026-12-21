import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-accent text-accent-ink hover:brightness-110 active:brightness-95 disabled:opacity-60",
  secondary: "bg-surface text-ink border border-line hover:bg-surface-2 disabled:opacity-60",
  ghost: "text-ink-2 hover:bg-surface-2 hover:text-ink disabled:opacity-50",
  danger: "bg-danger text-white hover:brightness-110 disabled:opacity-60",
};

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean; size?: "sm" | "md" }>(
  function Button({ variant = "secondary", loading, size = "md", className = "", children, disabled, ...rest }, ref) {
    // Fitts's law: fingers get taller targets than a mouse pointer does.
    const sz = size === "sm" ? "h-8 px-2.5 text-[13px] gap-1.5 pointer-coarse:h-10" : "h-9 px-3.5 text-sm gap-2 pointer-coarse:h-11";
    return (
      <button
        ref={ref}
        className={`inline-flex items-center justify-center press rounded-lg font-medium ${sz} ${VARIANTS[variant]} ${className}`}
        disabled={disabled || loading}
        {...rest}
      >
        {loading && <Loader2 size={15} className="animate-spin" aria-hidden />}
        {children}
      </button>
    );
  },
);

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }>(
  function IconButton({ label, active, className = "", children, ...rest }, ref) {
    return (
      <button
        ref={ref}
        aria-label={label}
        title={label}
        className={`press inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg pointer-coarse:h-11 pointer-coarse:w-10 ${
          active ? "bg-surface-2 text-ink" : "text-ink-3 hover:bg-surface-2 hover:text-ink"
        } ${className}`}
        {...rest}
      >
        {children}
      </button>
    );
  },
);

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className = "", ...rest }, ref) {
  return (
    <input
      ref={ref}
      className={`h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink placeholder:text-ink-3 transition-colors focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20 ${className}`}
      {...rest}
    />
  );
});

export function Field({ label, htmlFor, children, hint }: { label: string; htmlFor: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-ink-3">{hint}</p>}
    </div>
  );
}

export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <img src="/favicon.svg" width="26" height="26" alt="" aria-hidden className="rounded-[7px]" />
      <span className="text-[15px] font-semibold tracking-tight text-ink">Files</span>
    </span>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: "info" | "danger"; title: string; children?: ReactNode }) {
  const cls = tone === "danger" ? "border-danger/30 bg-danger-soft" : "border-line bg-surface-2";
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`reveal-down rounded-lg border px-3.5 py-3 text-sm ${cls}`}>
      <p className={`font-medium ${tone === "danger" ? "text-danger" : "text-ink"}`}>{title}</p>
      {children && <div className="mt-1 text-ink-2">{children}</div>}
    </div>
  );
}

/** A list that couldn't be loaded: never leave it looking empty or still loading. */
export function LoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[13px]" role="alert">
      <span className="text-danger">Couldn't load {what}.</span>
      <Button size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** Placeholder rows shaped like the list that is coming. Never shows real names. */
export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className="divide-y divide-line rounded-lg border border-line" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-12 items-center gap-3 px-3">
          <div className="skeleton h-6 w-6 rounded-md" />
          <div className="skeleton h-3" style={{ width: `${55 - i * 9}%` }} />
        </div>
      ))}
    </div>
  );
}
