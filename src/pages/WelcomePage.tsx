import React, { useState } from 'react';
import { ArrowRight, ShieldAlert, ShieldCheck } from 'lucide-react';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { useApp } from '../context/AppContext';

const COMMUNITY_RULES = [
  'You must be at least 18 years old to access this platform.',
  'Treat every participant with respect. Harassment, hate speech, or threats are prohibited.',
  'No nudity, sexually explicit behavior, or non-consensual recording is permitted.',
  'Use the Report button immediately if anyone violates these rules.',
];

export function WelcomePage() {
  const { ageConfirmed, onlineCount, confirmAdultAndStart } = useApp();
  const [checkedAdult, setCheckedAdult] = useState<boolean>(ageConfirmed);
  const [error, setError] = useState<string | null>(null);

  const handleStart = (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkedAdult) {
      setError('You must confirm that you are 18 years of age or older before entering.');
      return;
    }
    setError(null);
    confirmAdultAndStart();
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-[#050507] dark:text-[#F4F4F6] flex flex-col transition-colors duration-150">
      {/* Minimal Header with Live Online Counter & Theme Toggle */}
      <header className="border-b border-slate-200 dark:border-white/[0.08] bg-white/85 dark:bg-[#050507]/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <span className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            Vesper
          </span>
          <div className="flex items-center gap-4">
            <span className="text-xs sm:text-sm font-medium text-slate-600 dark:text-[#A1A1AA] tabular-nums whitespace-nowrap">
              <span className="font-semibold text-slate-900 dark:text-white">
                {onlineCount}
              </span>{' '}
              online
            </span>
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Centered Minimal Welcome Gate */}
      <main className="flex-1 flex items-center justify-center px-4 py-10 sm:py-16">
        <form
          onSubmit={handleStart}
          className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-white/[0.09] bg-white dark:bg-[#0B0B10] p-6 sm:p-8 shadow-sm dark:shadow-none animate-panel-enter"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-[#7C3AED] dark:text-[#A78BFA]">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>18+ Adults Only</span>
          </div>

          <h1 className="mt-3 font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
            Video & text chat.
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-slate-600 dark:text-[#A1A1AA]">
            This platform is strictly for adults aged 18 and older. Review the
            community rules below and confirm your age to begin.
          </p>

          {/* Essential Community Rules */}
          <div className="mt-6 rounded-xl border border-slate-200 dark:border-white/[0.08] bg-slate-50 dark:bg-[#08080C] p-4 sm:p-5">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
              <ShieldCheck className="h-4 w-4 text-[#7C3AED] dark:text-[#A78BFA]" />
              <span>Community Rules</span>
            </div>
            <ul className="mt-3 space-y-2.5 text-xs sm:text-sm leading-relaxed text-slate-700 dark:text-[#D4D4D8]">
              {COMMUNITY_RULES.map((rule, index) => (
                <li key={rule} className="flex items-start gap-2.5">
                  <span className="font-mono text-xs text-[#7C3AED] dark:text-[#A78BFA] pt-0.5 tabular-nums">
                    0{index + 1}.
                  </span>
                  <span>{rule}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* 18+ Adult Confirmation Checkbox */}
          <label
            htmlFor="adult-confirm-checkbox"
            className={`mt-5 flex items-start gap-3 rounded-xl border p-4 cursor-pointer transition-colors ${
              error
                ? 'border-rose-500/60 bg-rose-50 dark:bg-rose-950/25'
                : checkedAdult
                  ? 'border-[#8B5CF6]/60 bg-[#8B5CF6]/5 dark:bg-[#8B5CF6]/10'
                  : 'border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-[#08080C]'
            }`}
          >
            <input
              id="adult-confirm-checkbox"
              type="checkbox"
              checked={checkedAdult}
              onChange={(e) => {
                setCheckedAdult(e.target.checked);
                if (e.target.checked && error) setError(null);
              }}
              className="mt-0.5 h-4 w-4 shrink-0 rounded accent-[#7C3AED]"
            />
            <span className="text-xs sm:text-sm font-medium leading-snug text-slate-800 dark:text-[#E4E4E7]">
              I confirm that I am 18 years of age or older and agree to follow the
              community rules.
            </span>
          </label>

          {error && (
            <p className="mt-2.5 text-xs font-medium text-rose-600 dark:text-rose-400" role="alert">
              {error}
            </p>
          )}

          <button
            type="submit"
            className={`mt-6 w-full inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3.5 text-sm font-semibold text-white transition-colors duration-150 ${
              checkedAdult
                ? 'bg-[#7C3AED] hover:bg-[#6D28D9]'
                : 'bg-slate-400 dark:bg-[#272732] dark:text-[#A1A1AA] hover:bg-slate-500 dark:hover:bg-[#323240]'
            }`}
          >
            <span>Start</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </form>
      </main>
    </div>
  );
}
