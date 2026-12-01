import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { signal } from "@/lib/client/signal";

/**
 * Sleep when done: armed by the user before they step away, it puts the
 * computer to sleep once no Claude in any open project is working. A Claude
 * waiting on the user holds it off for 30 minutes from when the last one
 * stopped working, then it sleeps anyway. Blueprint's own updates and
 * generations, which a turn's end starts, finish first. One shot: it disarms
 * before sleeping, so waking up to the same quiet tabs does not sleep again.
 */

/** All done: long enough for a queued review to be typed in and start a new turn (lib/agent/context.ts sendBatch). */
const GRACE = 60_000;
/** Some Claude asked the user something and nobody answered. */
const UNANSWERED = 30 * 60_000;

export interface SleepState {
  armed: boolean;
  /** Live agent tabs across every open project, by what they are doing. */
  working: number;
  waiting: number;
  /** When the last working tab stopped; null while one works. */
  quietSince: number | null;
  /** A blueprint update or generation is holding the sleep off. */
  held: boolean;
}

/** When the computer goes to sleep, or null while a Claude is working. */
export function sleepAt(s: SleepState): number | null {
  if (s.working || s.quietSince === null) return null;
  return s.quietSince + (s.waiting ? UNANSWERED : GRACE);
}

const EMPTY: SleepState = { armed: false, working: 0, waiting: 0, quietSince: null, held: false };
let state: SleepState = EMPTY;
const { subscribe, emit } = signal();
const set = (next: SleepState) => {
  state = next;
  emit();
};
export const useSleepWhenDone = () => useSyncExternalStore(subscribe, () => state, () => EMPTY);

/** What the workspace's agent tabs are doing (components/agent/tab-status.ts). */
export function reportAgents(tabs: { live: boolean; status?: string }[]) {
  const live = tabs.filter((t) => t.live);
  const working = live.filter((t) => t.status === "working").length;
  const waiting = live.filter((t) => t.status === "waiting").length;
  if (working === state.working && waiting === state.waiting) return;
  const quietSince = working ? null : (state.quietSince ?? Date.now());
  set({ ...state, working, waiting, quietSince });
}

let timer: ReturnType<typeof setInterval> | undefined;

export function setSleepWhenDone(armed: boolean) {
  clearInterval(timer);
  timer = armed ? setInterval(() => void tick(), 5000) : undefined;
  // Quiet from before it was armed does not count toward the wait.
  set({ ...state, armed, held: false, quietSince: state.working ? null : Date.now() });
}

/** Any project's blueprint still being written: sleeping would leave it half done. */
async function blueprintsBusy(): Promise<boolean> {
  try {
    const { projects } = (await (await fetch("/api/projects")).json()) as {
      projects: { update?: { status?: string } | null; blueprint?: { status?: string } }[];
    };
    return projects.some((p) => p.update?.status === "running" || p.blueprint?.status === "generating");
  } catch {
    return false;
  }
}

let checking = false;
// Measured against the clock each tick, since a timer in a hidden window can be held back.
async function tick() {
  const at = sleepAt(state);
  if (!state.armed || at === null || Date.now() < at || checking) return;
  checking = true;
  try {
    const busy = await blueprintsBusy();
    if (!state.armed || sleepAt(state) === null) return;
    if (busy) {
      if (!state.held) set({ ...state, held: true });
      return;
    }
    setSleepWhenDone(false);
    await invoke("sleep_now").catch(() => {});
  } finally {
    checking = false;
  }
}
