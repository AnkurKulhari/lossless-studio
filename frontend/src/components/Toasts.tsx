import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useToasts, type ToastKind } from "../state/toasts";

const STYLE: Record<ToastKind, { icon: typeof Info; tone: string }> = {
  info: { icon: Info, tone: "text-sky-300" },
  success: { icon: CheckCircle2, tone: "text-emerald-300" },
  error: { icon: AlertCircle, tone: "text-red-300" },
};

export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  return (
    <div
      className="pointer-events-none absolute top-[76px] right-4 z-[60] flex w-80 flex-col gap-2"
      aria-live="polite"
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((t) => {
        const { icon: Icon, tone } = STYLE[t.kind];
        return (
          <div
            key={t.id}
            role={t.kind === "error" ? "alert" : "status"}
            className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-hairline bg-[#2c2c2e]/90 p-3 text-[12.5px] leading-snug text-white shadow-xl shadow-black/50 backdrop-blur-xl [animation:slide-in_0.2s_ease-out]"
          >
            <Icon size={16} className={`mt-px shrink-0 ${tone}`} />
            <span className="min-w-0 flex-1">{t.text}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismiss(t.id)}
              className="grid size-5 shrink-0 place-items-center rounded-full text-white/45 hover:text-white"
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
