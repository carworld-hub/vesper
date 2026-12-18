import { useEffect } from 'react';
import { Check, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';

export function Toast() {
  const { toastMessage, dismissToast } = useApp();

  useEffect(() => {
    if (!toastMessage) return;
    const timer = window.setTimeout(() => {
      dismissToast();
    }, 3400);
    return () => window.clearTimeout(timer);
  }, [toastMessage, dismissToast]);

  if (!toastMessage) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-5 right-5 z-50 flex max-w-sm items-center gap-3 rounded-xl border border-slate-200 dark:border-white/12 bg-white dark:bg-[#14141C] px-4 py-3 text-sm text-slate-900 dark:text-[#F4F4F6] shadow-2xl animate-panel-enter"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#8B5CF6]/15 dark:bg-[#8B5CF6]/20 text-[#7C3AED] dark:text-[#A78BFA]">
        <Check className="h-3.5 w-3.5" />
      </span>
      <span className="leading-snug">{toastMessage}</span>
      <button
        type="button"
        onClick={dismissToast}
        aria-label="Dismiss notification"
        className="ml-1 shrink-0 rounded-md p-1 text-slate-400 dark:text-[#A1A1AA] transition-colors duration-150 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-900 dark:hover:text-white"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
