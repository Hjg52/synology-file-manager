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
    const sz = size === "sm" ? "h-8 px-2.5 text-[13px] gap-1.5" : "h-9 px-3.5 text-sm gap-2";
    return (
      <button
        ref={ref}
        className={`inline-flex items-center justify-center rounded-lg font-medium transition-colors ${sz} ${VARIANTS[variant]} ${className}`}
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
        className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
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
      <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
        <rect x="3" y="5" width="26" height="22" rx="5" fill="var(--accent)" />
        <rect x="8" y="11" width="16" height="2.5" rx="1.25" fill="var(--accent-ink)" />
        <rect x="8" y="16" width="16" height="2.5" rx="1.25" fill="var(--accent-ink)" opacity=".7" />
        <circle cx="22" cy="22" r="1.6" fill="var(--accent-ink)" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight text-ink">Files</span>
    </span>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: "info" | "danger"; title: string; children?: ReactNode }) {
  const cls = tone === "danger" ? "border-danger/30 bg-danger-soft" : "border-line bg-surface-2";
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`rounded-lg border px-3.5 py-3 text-sm ${cls}`}>
      <p className={`font-medium ${tone === "danger" ? "text-danger" : "text-ink"}`}>{title}</p>
      {children && <div className="mt-1 text-ink-2">{children}</div>}
    </div>
  );
}
