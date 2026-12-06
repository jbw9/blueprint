"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { BOX_H, layoutDiagram } from "@/lib/blueprint/diagram";
import type { Anatomy } from "@/lib/blueprint/schema";
import type { BlockDiff, Commit, FileChange, BlueprintDiff, PartDiff, RowDiff, Verdict } from "@/lib/server/diff";
import { hunksOf, type HunkLines } from "@/lib/client/hunks";
import { TOKEN_COLOR, highlight, langOf } from "@/lib/client/highlight";
import { cn } from "@/lib/client/utils";
import { apiFetch } from "@/lib/client/api-fetch";

/**
 * Diff mode: the same level, saying what a commit did to it.
 *
 * Not a separate screen. A diff view beside the blueprint would be a second thing to
 * learn and would lose the one property that makes this worth building — that
 * the reader already knows where everything on this level is, so a red row and
 * a green row in a place they recognise is a review they can do at a glance.
 * So every piece here DECORATES: `SectionTint` wraps a card the canvas already
 * draws, `SchemaDiff` replaces one block with the same block in two colours.
 *
 * What is gone stays on screen. The whole claim of "the old schema in red
 * beside the new in green" is that both are visible at once; a diff that only
 * shows what is now there is the file listing the reader was already able to
 * get from git.
 *
 * Red/green are `--color-diff-*` (app/globals.css), read through inline
 * `var()` rather than Tailwind classes — see the note there. They are
 * deliberately not the state families: a verdict is about a commit, a state is
 * about the analysis, and tinting one with the other's colours would claim
 * that a deleted thing was alarming.
 */

/* ── the tokens, as the only place that names them ───────────── */

export const TINT: Record<Exclude<Verdict, "untouched">, { ink: string; surface: string; line: string; mark: string }> = {
  added: { ink: "var(--color-diff-add-ink)", surface: "var(--color-diff-add-surface)", line: "var(--color-diff-add-line)", mark: "+" },
  removed: { ink: "var(--color-diff-remove-ink)", surface: "var(--color-diff-remove-surface)", line: "var(--color-diff-remove-line)", mark: "−" },
  // `changed` borrows the amber family, which already means "look here, this
  // is not settled" everywhere else on the page.
  changed: { ink: "var(--color-amber-ink)", surface: "var(--color-amber-surface)", line: "var(--color-amber-line)", mark: "~" },
};

export const WORD: Record<Verdict, string> = { added: "new", removed: "gone", changed: "changed", untouched: "unchanged" };

/* ── loading one ─────────────────────────────────────────────── */

export interface DiffState {
  /** null while off: diff mode is the presence of an answer, not a flag beside one. */
  diff: BlueprintDiff | null;
  loading: boolean;
  error?: string;
  from?: string;
  to?: string;
  /** `pr:<n>` or `<base>...<branch>`, where the diff is a review (lib/server/review.ts); it then sets both ends. */
  review?: string;
  commits: Commit[];
  /** Whether the commit list has been read: until then an empty one is not yet known to be empty. */
  listed: boolean;
  /** What the checkout is, once known: commits need git, issues need GitHub. */
  repo: { git: boolean; github: boolean } | null;
  setRange: (from?: string, to?: string) => void;
  setReview: (spec?: string) => void;
  /** Asks again for the same diff, when something it is drawn from was made since (a review's blueprint after). */
  reload: () => void;
  off: () => void;
}

const Ctx = createContext<DiffState | null>(null);

/** The open diff, or null. Any component on a level can ask without being passed it. */
export const useDiff = () => useContext(Ctx);

/** The verdict on one section, by the path the canvas navigates by. */
function useVerdict(path: string[]): Verdict {
  const d = useDiff();
  const key = path.join("/");
  return useMemo(() => d?.diff?.sections.find((s) => s.path.join("/") === key)?.verdict ?? "untouched", [d, key]);
}

/** This level's block diffs, by index in `anatomy`. */
export function useBlockDiffs(path: string[]): Map<number, BlockDiff> {
  const d = useDiff();
  const key = path.join("/");
  return useMemo(
    () => new Map((d?.diff?.blocks ?? []).filter((b) => b.path.join("/") === key).map((b) => [b.at, b])),
    [d, key],
  );
}

/**
 * Holds the comparison for everything below it. Mounted once, around the
 * canvas; `on` turns the mode on and the provider does the fetching, so no
 * level has to know the API exists.
 */
export const OPEN_DIFF = "blueprint:diff";

/**
 * Anything can ask for diff mode: the title bar's button dispatches this, and
 * `DiffPanel` (components/review/diff-panel.tsx) opens on the same event.
 */
export const openDiff = () => window.dispatchEvent(new Event(OPEN_DIFF));

const OPEN_REVIEW = "blueprint:review";
/** Diff mode on one review (`pr:<n>`, `<base>...<branch>`, `turn:<id>` or `turn:latest`), from outside the provider, as the status bar is. */
export const openReview = (spec: string) => {
  window.dispatchEvent(new CustomEvent<string>(OPEN_REVIEW, { detail: spec }));
  openDiff();
};

/**
 * Diff mode, owned here and asked for from anywhere — the same event-bus shape
 * Settings and Projects use, so the title bar does not have to hold state the
 * canvas is the one to read.
 *
 * The event only ever turns the mode ON. Leaving is `off`, which the panel's
 * "Leave diff" calls — one way in and one way out, rather than a flip whose
 * meaning depends on state the title bar cannot see.
 */
export function DiffMode({ blueprint, children }: { blueprint: string; children: React.ReactNode }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const go = () => setOn(true);
    window.addEventListener(OPEN_DIFF, go);
    return () => window.removeEventListener(OPEN_DIFF, go);
  }, []);
  return (
    <DiffProvider blueprint={blueprint} on={on} onOff={() => setOn(false)}>
      {children}
    </DiffProvider>
  );
}

type Answer = { q: string; diff?: BlueprintDiff; error?: string };

const queryOf = (blueprint: string, from?: string, to?: string, review?: string) => {
  const q = new URLSearchParams({ blueprint });
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  if (review) q.set("review", review);
  return q.toString();
};

const SHA = /^[0-9a-f]{7,40}$/;
/** Between two commits named by sha the answer cannot change, so it is kept; a branch, a review or the working tree moves. */
const fixed = (from?: string, to?: string, review?: string) => !review && !!to && SHA.test(to) && !!from && SHA.test(from.replace(/~1$/, ""));
/** Answers kept for this opening of the history: in flight, and settled so a render can read one without waiting. */
const kept = new Map<string, Promise<Answer>>();
const done = new Map<string, Answer>();

function ask(q: string, keep: boolean): Promise<Answer> {
  const had = kept.get(q);
  if (had) return had;
  const p: Promise<Answer> = apiFetch(`/api/diff?${q}`)
    .then((r) => r.json())
    .then((j) => (j.error ? { q, error: j.error as string } : { q, diff: j as BlueprintDiff }))
    .catch(() => ({ q, error: "Could not read the checkout." }));
  if (!keep) return p;
  kept.set(q, p);
  void p.then((a) => {
    if (kept.get(q) !== p) return;
    if (a.error) kept.delete(q);
    else done.set(q, a);
  });
  return p;
}

function DiffProvider({ blueprint, on, onOff, children }: { blueprint: string; on: boolean; onOff: () => void; children: React.ReactNode }) {
  const [range, setR] = useState<{ from?: string; to?: string; review?: string }>({});
  const [commits, setCommits] = useState<Commit[]>([]);
  const [listed, setListed] = useState(false);
  // Read with the blueprint, not with the mode, so the title bar knows whether to offer it at all.
  const [repo, setRepo] = useState<{ blueprint: string; git: boolean; github: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    apiFetch(`/api/diff?blueprint=${encodeURIComponent(blueprint)}&repo=1`)
      .then((r) => r.json())
      .then((j: { git?: boolean; github?: boolean }) => live && setRepo({ blueprint, git: !!j.git, github: !!j.github }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [blueprint]);
  const known = useMemo(() => (repo?.blueprint === blueprint ? { git: repo.git, github: repo.github } : null), [repo, blueprint]);
  // Nothing asked for is the newest commit, as a history opens (D76) — read
  // here, so the panel, the bar and the blueprint all mean the same change.
  const idle = !range.from && !range.to && !range.review;
  const newest = commits[0];
  const shown = idle && newest ? { from: `${newest.sha}~1`, to: newest.sha } : range;
  /**
   * The answer and the question it answers, in one piece of state. `loading` is
   * then derived — whether the answer in hand is for the comparison being
   * asked about — rather than a second flag set from inside the effect, which
   * is the cascading render `react-hooks/set-state-in-effect` is about and
   * which `useInstalled` (components/agent/agents.tsx) avoids the same way.
   */
  const [got, setGot] = useState<Answer>();
  const asked = queryOf(blueprint, shown.from, shown.to, range.review);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    // Nothing is cleared on the way out: `value` below hands out null while
    // off, so the last answer is simply not read, and turning the mode back on
    // re-fetches over it.
    // Idle, it waits for the list that names the newest commit.
    if (!on || (idle && !listed) || done.has(asked)) return;
    let live = true;
    void ask(asked, fixed(shown.from, shown.to, range.review)).then((a) => live && setGot(a));
    return () => {
      live = false;
    };
  }, [on, asked, again, idle, listed, shown.from, shown.to, range.review]);

  // Read again each time the history is asked for: commits made since (Claude's) would be missing from it.
  const [asks, setAsks] = useState(0);
  useEffect(() => {
    const ask = () => {
      // The blueprint may have been updated since, and an answer names its sections.
      kept.clear();
      done.clear();
      setAsks((n) => n + 1);
    };
    window.addEventListener(OPEN_DIFF, ask);
    return () => window.removeEventListener(OPEN_DIFF, ask);
  }, []);
  useEffect(() => {
    if (!on) return;
    let live = true;
    apiFetch(`/api/diff?blueprint=${encodeURIComponent(blueprint)}&commits=1`)
      .then((r) => r.json())
      .then((j) => live && setCommits(j.commits ?? []))
      .catch(() => {})
      .finally(() => live && setListed(true));
    return () => {
      live = false;
    };
  }, [blueprint, on, asks]);

  const here = got?.q === asked ? got : done.get(asked);

  // The commits either side of the one read are read ahead, so walking the history waits on nothing.
  useEffect(() => {
    if (!on || !here || range.review || !shown.to || shown.from !== `${shown.to}~1`) return;
    const at = commits.findIndex((c) => c.sha === shown.to);
    if (at < 0) return;
    for (const c of [commits[at + 1], commits[at - 1]]) if (c) void ask(queryOf(blueprint, `${c.sha}~1`, c.sha), true);
  }, [on, here, range.review, shown.from, shown.to, commits, blueprint]);

  const setRange = useCallback((from?: string, to?: string) => setR({ from, to }), []);
  const setReview = useCallback((review?: string) => setR({ review }), []);
  const reload = useCallback(() => {
    kept.delete(asked);
    done.delete(asked);
    setAgain((n) => n + 1);
  }, [asked]);
  useEffect(() => {
    const on = (e: Event) => setR({ review: (e as CustomEvent<string>).detail });
    window.addEventListener(OPEN_REVIEW, on);
    return () => window.removeEventListener(OPEN_REVIEW, on);
  }, []);
  const value = useMemo<DiffState>(
    () => ({ diff: on ? (here?.diff ?? null) : null, loading: on && !here, error: here?.error, ...range, from: shown.from, to: shown.to, commits, listed, repo: known, setRange, setReview, reload, off: onOff }),
    [on, here, range, shown.from, shown.to, commits, listed, known, setRange, setReview, reload, onOff],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** A verdict as a word in its own colours. */
function Pill({ verdict, children }: { verdict: Exclude<Verdict, "untouched">; children: React.ReactNode }) {
  const t = TINT[verdict];
  return (
    <span
      className="rounded border px-2 py-[3px] font-mono text-[10.5px] leading-none"
      style={{ color: t.ink, background: t.surface, borderColor: t.line }}
    >
      {children}
    </span>
  );
}

/**
 * A file's hunks as the code pane draws code (components/blueprint/source-view.tsx
 * `SourceView`): real line numbers, old and new, and the code coloured by
 * lib/client/highlight.ts. Each line is coloured on its own, so a block comment
 * spanning a hunk boundary reads as code; that is the price of drawing only
 * what changed.
 */
export function Hunks({ file, only }: { file: FileChange; only?: (h: HunkLines) => boolean }) {
  const hunks = useMemo(() => hunksOf(file.diff).filter((h) => !only || only(h)), [file.diff, only]);
  const lang = langOf(file.path);
  if (!hunks.length) return <p className="px-1 py-1 text-[12px] text-muted-slate">No lines to show: the file is binary, or only its mode changed.</p>;
  const BG = { "+": TINT.added.surface, "-": TINT.removed.surface, " ": undefined };
  return (
    <div className="mt-1 overflow-x-auto rounded-md border border-border-gray bg-code">
      <pre className="min-w-full font-mono text-[12px] leading-[1.6]">
        {hunks.map((h, i) => (
          <div key={i} className={cn(i > 0 && "border-t border-border-gray")}>
            <div className="sticky left-0 px-3 py-0.5 text-[10.5px] text-faint">
              line {h.newStart}
            </div>
            {h.lines.map((l, j) => (
              <div key={j} className="flex" style={{ background: BG[l.kind] }}>
                <span className="tnum w-9 shrink-0 select-none pr-1.5 text-right text-faint">{l.old ?? ""}</span>
                <span className="tnum w-9 shrink-0 select-none border-r border-border-gray pr-1.5 text-right text-faint">{l.new ?? ""}</span>
                <span
                  className="w-4 shrink-0 select-none text-center"
                  style={{ color: l.kind === "+" ? TINT.added.ink : l.kind === "-" ? TINT.removed.ink : undefined }}
                >
                  {l.kind === " " ? "" : l.kind === "+" ? "+" : "−"}
                </span>
                <code className="whitespace-pre pr-4 text-code-plain">
                  {l.text
                    ? highlight(l.text, lang)[0].map((t, k) => (
                        <span key={k} style={{ color: TOKEN_COLOR[t.kind] }}>
                          {t.text}
                        </span>
                      ))
                    : " "}
                </code>
              </div>
            ))}
          </div>
        ))}
      </pre>
    </div>
  );
}

/* ── a section card, tinted ──────────────────────────────────── */

/**
 * Wraps a card or row the canvas already drew. `untouched` returns the child
 * untouched — a diff that restyled every card would make the three that moved
 * harder to find, not easier.
 */
export function SectionTint({ path, children }: { path: string[]; children: React.ReactNode }) {
  const verdict = useVerdict(path);
  if (verdict === "untouched") return children;
  const t = TINT[verdict];
  return (
    <div className="relative" style={{ background: t.surface, boxShadow: `inset 0 0 0 1.5px ${t.line}` }}>
      <span
        className="absolute -top-2 left-3 z-10 border px-1.5 py-[2px] font-mono text-[9.5px] uppercase leading-none tracking-[0.08em]"
        style={{ color: t.ink, background: t.surface, borderColor: t.line }}
      >
        {WORD[verdict]}
      </span>
      {/* Struck, not hidden: the reader has to be able to read what went. */}
      <div className={cn(verdict === "removed" && "opacity-70 [&_*]:line-through")}>{children}</div>
    </div>
  );
}

/**
 * The sections this level had and no longer does, listed under its own cards.
 * Nothing else on the page can show these — they are not in the tree any more
 * — so without this the one verdict a reviewer most needs is the one that
 * cannot be rendered.
 */
export function RemovedSections({ path }: { path: string[] }) {
  const d = useDiff();
  const here = (d?.diff?.sections ?? []).filter((s) => s.verdict === "removed" && s.path.length === path.length + 1 && s.path.slice(0, -1).join("/") === path.join("/"));
  if (!here.length) return null;
  const t = TINT.removed;
  return (
    <div className="mt-4 space-y-2">
      {here.map((s) => (
        <div
          key={s.id}
          className="rounded-md border px-4 py-3"
          style={{ background: t.surface, borderColor: t.line }}
        >
          <span className="flex items-center gap-2">
            <span className="truncate text-[15px] font-semibold tracking-[-0.01em] line-through" style={{ color: t.ink }}>
              {s.title}
            </span>
            <Pill verdict="removed">gone</Pill>
          </span>
          {s.files.length ? (
            <span className="mt-1 block font-mono text-[11px] text-muted-slate">{s.files.map((f) => f.path).join(", ")}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/* ── a block, in two colours ─────────────────────────────────── */

/**
 * One block, diffed. Returns null where this block did not move, so the level
 * goes on rendering its own — the diff only ever replaces what it has
 * something to say about.
 */
export function BlockDiffView({ block, diff }: { block: Anatomy; diff: BlockDiff }) {
  if (diff.boxes && block.kind === "diagram") return <DiagramDiff block={block} boxes={diff.boxes} arrows={diff.arrows ?? []} />;
  if (diff.rows) return <RowsDiff kind={diff.kind} rows={diff.rows} block={block} />;
  return <Replaced verdict={diff.verdict} kind={diff.kind} />;
}

function Replaced({ verdict, kind }: { verdict: Verdict; kind: string }) {
  if (verdict === "untouched") return null;
  return (
    <p className="text-[12.5px] text-on-surface-variant">
      <Pill verdict={verdict as Exclude<Verdict, "untouched">}>{WORD[verdict]}</Pill>{" "}
      <span className="font-mono text-[11.5px]">{kind}</span> block
    </p>
  );
}

/**
 * A `schema` or `table`, row-wise: the dropped column red and struck, the new
 * ones green, in place among the ones that stayed. One table, not two side by
 * side — a reader comparing two tables is doing the diff themselves, which is
 * the work this is meant to have already done.
 */
function RowsDiff({ kind, rows, block }: { kind: Anatomy["kind"]; rows: RowDiff[]; block: Anatomy }) {
  const columns =
    block.kind === "schema"
      ? ["column", "type", "key", "null", "note"]
      : block.kind === "table"
        ? block.columns
        : null;
  const title = block.kind === "schema" ? block.table : block.kind === "table" ? block.caption : undefined;
  return (
    <div className="min-w-0">
      {title ? <p className="mb-2.5 font-mono text-[12.5px] font-semibold text-ink">{title}</p> : null}
      <div className="overflow-x-auto rounded-md border border-border-gray bg-card">
        <table className="w-full border-collapse text-left text-[13px]">
          {columns ? (
            <thead>
              <tr className="border-b border-border-gray bg-surface">
                <th className="w-7 px-2 py-2" />
                {columns.map((c) => (
                  <th key={c} className="px-3 py-2 font-mono text-[10.5px] font-medium uppercase tracking-[0.07em] text-faint">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {rows.map((r, i) => {
              const t = r.verdict === "untouched" ? null : TINT[r.verdict];
              // A removed row shows what it was; everything else shows what it
              // is now, with the old cells kept beside a changed one.
              const cells = r.verdict === "removed" ? (r.before ?? []) : (r.after ?? r.before ?? []);
              return (
                <tr key={`${r.key}-${i}`} className="border-b border-border-gray last:border-0" style={t ? { background: t.surface } : undefined}>
                  <td className="px-2 py-2 align-top font-mono text-[12px] leading-snug" style={t ? { color: t.ink } : undefined}>
                    {t?.mark}
                  </td>
                  {cells.map((cell, j) => (
                    <td
                      key={j}
                      className={cn("px-3 py-2 align-top leading-snug", r.verdict === "removed" && "line-through", j === 0 && "font-medium")}
                      style={t ? { color: t.ink } : undefined}
                    >
                      {cell}
                      {/* Only a changed cell carries its old value, right where
                          the reader is already looking. */}
                      {r.verdict === "changed" && r.before?.[j] !== undefined && r.before[j] !== cell ? (
                        <span className="ml-2 line-through" style={{ color: TINT.removed.ink }}>
                          {r.before[j]}
                        </span>
                      ) : null}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 font-mono text-[10.5px] text-faint">{kind} · red went, green arrived</p>
    </div>
  );
}

/**
 * The picture, diffed: the boxes a commit took out in red, the ones it added
 * in green, on ONE diagram. Both sets are laid out together — a box that is
 * gone keeps its place in the grid, so a changed database architecture reads
 * as the old shape fading out of the new one rather than as two pictures the
 * reader has to align by eye.
 *
 * Fills and strokes are inline `var()`, which is exactly why the diff tokens
 * are declared outside `@theme` (app/globals.css).
 */
export function DiagramDiff({
  block,
  boxes,
  arrows,
  legend = "red went, green arrived",
}: {
  block: Extract<Anatomy, { kind: "diagram" }>;
  boxes: PartDiff[];
  arrows: PartDiff[];
  /** What the colours mean here: a plan's are still to come (components/agent/plan.tsx). */
  legend?: string;
}) {
  const verdictOf = new Map(boxes.map((b) => [b.key, b.verdict]));
  const arrowOf = new Map(arrows.map((a) => [a.key, a.verdict]));
  // Boxes only the other side has are not in this block — added ones when it
  // is the `from` side's (a plan), gone ones when it is the `to` side's (the
  // blueprint on screen) — so they are placed after the ones that are, on a row of
  // their own. Arrows the other side had between boxes now drawn come back
  // the same way, so a dropped hand-off is a red line where it used to run.
  const extra = boxes.filter((b) => b.verdict !== "untouched" && !block.boxes.some((x) => x.id === b.key));
  const row = Math.max(0, ...block.boxes.map((b) => b.row)) + 1;
  const ids = new Set([...block.boxes.map((b) => b.id), ...extra.map((b) => b.key)]);
  const lost = arrows
    .filter((a) => a.verdict !== "untouched" && !block.arrows.some((x) => `${x.from}→${x.to}` === a.key))
    .map((a) => ({ from: a.key.split("→")[0], to: a.key.split("→")[1], label: a.label }))
    .filter((a) => ids.has(a.from) && ids.has(a.to));
  const whole: Extract<Anatomy, { kind: "diagram" }> = {
    ...block,
    boxes: [...block.boxes, ...extra.map((b, i) => ({ id: b.key, label: b.label ?? b.key, col: i, row }))],
    arrows: [...block.arrows, ...lost],
  };
  const { W, H, boxes: placed, arrows: drawn } = layoutDiagram(whole);

  return (
    <figure className="min-w-0">
      <figcaption className="mb-3 max-w-[1000px]">
        <span className="text-[14px] font-medium text-on-surface">{block.caption}</span>
        <span className="ml-2.5 whitespace-nowrap font-mono text-[10.5px] text-faint">{legend}</span>
      </figcaption>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${block.caption} — what changed`} className="block h-auto" style={{ width: "100%", maxWidth: W * 1.35, minWidth: W * 0.7 }}>
          <defs>
            {(["added", "removed", "changed", "untouched"] as const).map((v) => (
              <marker key={v} id={`dd-${v}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M1 1.2L7 4 1 6.8z" fill={v === "untouched" ? "var(--color-wire)" : TINT[v].line} />
              </marker>
            ))}
          </defs>
          {/* `from`/`to` and not the index: the layout collapses two arrows
              between the same pair into one line, so positions do not line up
              with `block.arrows`. */}
          {drawn.map(({ d, label, from, to }, i) => {
            const v = arrowOf.get(`${from}→${to}`) ?? "untouched";
            const t = v === "untouched" ? null : TINT[v];
            return (
              <g key={i} opacity={v === "untouched" ? 0.45 : 1}>
                <path
                  d={d}
                  fill="none"
                  stroke={t?.line ?? "var(--color-wire)"}
                  strokeWidth={t ? 2 : 1.5}
                  strokeDasharray={v === "removed" ? "5 4" : undefined}
                  markerEnd={`url(#dd-${v})`}
                />
                {label ? (
                  <text
                    x={label.x}
                    y={label.y}
                    textAnchor={label.anchor}
                    fontSize="12"
                    fill={t?.ink ?? "var(--color-muted-slate)"}
                    stroke="var(--color-paper)"
                    strokeWidth="4"
                    strokeLinejoin="round"
                    paintOrder="stroke"
                  >
                    {label.text}
                  </text>
                ) : null}
              </g>
            );
          })}
          {placed.map(({ x, y, w, b }) => {
            const v = verdictOf.get(b.id) ?? "untouched";
            const t = v === "untouched" ? null : TINT[v];
            return (
              <g key={b.id} opacity={v === "untouched" ? 0.5 : 1}>
                <rect
                  x={x}
                  y={y}
                  width={w}
                  height={BOX_H}
                  rx="3"
                  fill={t?.surface ?? "var(--color-card)"}
                  stroke={t?.line ?? "var(--color-border-strong)"}
                  strokeWidth={t ? 2 : 1.5}
                  strokeDasharray={v === "removed" ? "5 4" : undefined}
                />
                <text
                  x={x + w / 2}
                  y={b.sub ? y + 26 : y + BOX_H / 2 + 6}
                  textAnchor="middle"
                  fontFamily="var(--font-display), Georgia, serif"
                  fontSize="18"
                  letterSpacing="-0.01em"
                  fill={t?.ink ?? "var(--color-ink)"}
                  textDecoration={v === "removed" ? "line-through" : undefined}
                >
                  {b.label}
                </text>
                {b.sub ? (
                  <text x={x + w / 2} y={y + 43} textAnchor="middle" fontSize="12" fill="var(--color-faint)">
                    {b.sub}
                  </text>
                ) : null}
                {t ? (
                  <text x={x + w - 11} y={y + 18} textAnchor="middle" fontSize="15" fontWeight="700" fill={t.ink}>
                    {t.mark}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}
