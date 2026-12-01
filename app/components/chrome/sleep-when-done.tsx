"use client";

import { useEffect, useState } from "react";
import { setSleepWhenDone, sleepAt, useSleepWhenDone } from "@/lib/client/sleep-when-done";
import { cn } from "@/lib/client/utils";

const left = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s >= 60 ? `${Math.ceil(s / 60)}m` : `${s}s`;
};

/**
 * The title bar's Sleep when done (lib/client/sleep-when-done.ts): offered
 * while a Claude is working, and once armed, kept in view with when the
 * computer will sleep until it does or the user turns it off.
 */
export function SleepWhenDone() {
  const s = useSleepWhenDone();
  const at = s.armed ? sleepAt(s) : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [at]);

  if (!s.armed && !s.working) return null;
  const said = !s.armed
    ? "Sleep when done"
    : s.held
      ? "Sleeps after the blueprint update"
      : at === null
        ? "Sleeps when Claude is done"
        : s.waiting
          ? `Sleeps in ${left(at - now)} unless answered`
          : `Sleeping in ${left(at - now)}`;
  return (
    <button
      type="button"
      aria-pressed={s.armed}
      onClick={() => setSleepWhenDone(!s.armed)}
      title={
        s.armed
          ? "Click to stay awake"
          : "Put the computer to sleep once every Claude session is done, or 30 minutes after one asks for you and nobody answers"
      }
      className={cn(
        "arrive mr-1.5 flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded border px-2.5 text-[12.5px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
        s.armed ? "border-accent-line bg-accent-surface text-accent" : "border-border-gray bg-card text-muted-slate hover:bg-surface-container hover:text-ink",
      )}
    >
      <svg aria-hidden viewBox="0 0 16 16" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
        <path d="M13 9.6A5.5 5.5 0 1 1 6.4 3a4.5 4.5 0 0 0 6.6 6.6Z" />
      </svg>
      <span>{said}</span>
      {s.armed ? <span aria-hidden className="opacity-70">×</span> : null}
    </button>
  );
}
