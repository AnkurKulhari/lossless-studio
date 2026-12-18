import { X } from "lucide-react";
import { useToasts } from "../state/toasts";

/** Top-center pills, as in the reference: plain text, an optional action, errors in red text. */
export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  return (
    <div
      className="pointer-events-none fixed top-4 left-1/2 z-[70] flex w-max max-w-[min(560px,90vw)] -translate-x-1/2 flex-col items-center gap-2"
      aria-live="polite"
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.kind === "error" ? "alert" : "status"}
          className="pointer-events-auto flex min-h-9 items-center gap-2 rounded-full bg-raised py-1.5 pr-1.5 pl-4 text-[13px] leading-snug font-medium shadow-xl shadow-black/50 ring-1 ring-white/[0.06] [animation:pop-in_0.18s_ease-out]"
        >
          <span className={`min-w-0 ${t.kind === "error" ? "text-red-300" : "text-white"}`}>{t.text}</span>
          {t.action && (
            <button
              type="button"
              onClick={() => {
                dismiss(t.id);
                t.action!.run();
              }}
              className="h-6 shrink-0 rounded-full bg-white px-2.5 text-[12px] font-semibold text-black hover:bg-white/90"
            >
              {t.action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => dismiss(t.id)}
            className="grid size-6 shrink-0 place-items-center rounded-full text-white/45 hover:bg-white/10 hover:text-white"
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
