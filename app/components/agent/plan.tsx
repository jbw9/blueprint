"use client";

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ExplainedBlock, type Explained } from "@/components/blueprint/blocks";
import { Button } from "@/components/ui/button";
import { goTo } from "@/components/chrome/crumbs";
import { useMaybeBlueprint } from "@/components/blueprint/blueprint-context";
import { findSection } from "@/lib/agent/act";
import { citations } from "@/lib/blueprint/coverage";
import type { BuiltBlueprint } from "@/lib/blueprint/build";
import { DiagramDiff, TINT, WORD } from "@/components/review/diff";
import { Eyebrow } from "@/components/ui/state";
import type { Anatomy, DiagramArrow, DiagramBox } from "@/lib/blueprint/schema";
import type { PartDiff, Verdict } from "@/lib/server/diff";
import { fileLines, parsePlan, pieces, planChoices, type Choice, type FileLine } from "@/lib/agent/plan";
import { cn, sleep } from "@/lib/client/utils";
import type { Status } from "@/lib/client/open-projects";
import { apiFetch } from "@/lib/client/api-fetch";

/**
 * A plan Claude wrote in plan mode, as a short design doc in a tab of its own
 * (components/agent/workspace.tsx), so it is read rather than scrolled past in the
 * terminal: a title and two sentences, then a few short sections, pictures
 * among them only where the plan needs one, and its Steps ticked off as
 * Claude builds it. A diagram is drawn the way the blueprint draws a diff (components/review/diff.tsx) —
 * a plan is a diff that has not happened yet — so what it adds is green, what
 * it changes amber and what it removes red, against the parts it leaves alone.
 *
 * It is accepted from here. Claude Code still asks in its terminal, and the
 * buttons at the foot are that question's own answers, read off the screen
 * and pressed there (lib/agent/plan.ts): answering in either place is the same.
 */

export interface Plan {
  text: string;
  file: string | null;
  /** 1 for the first plan in this tab, counting up as Claude revises it. */
  version: number;
  /** Waiting on the user, accepted, or sent back with what to change. */
  state: "open" | "approved" | "revising";
  /** When it was approved (ms), so what was built after it can be told from what came before. */
  approvedAt?: number;
  /** What the user asked to change, while Claude revises. */
  asked?: string;
  /** What the user asked for that this revision answers. */
  after?: string;
  /** Its steps as Claude marks them while it builds the plan (src-tauri/src/claude.rs, blueprint-plan-step). */
  steps?: StepMark[];
}

export interface StepMark {
  n: number;
  state: "doing" | "done" | "skipped";
  note: string | null;
}



/** The question's answers while Claude Code is asking it; polled, since it is drawn by another program. */
function useChoices(read: () => string[], on: boolean) {
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const reader = useRef(read);
  useEffect(() => {
    reader.current = read;
  });
  useEffect(() => {
    if (!on) return;
    const tick = () => {
      const next = planChoices(reader.current());
      setChoices((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
    };
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 400);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [on]);
  return on ? choices : null;
}

export function PlanView({
  plan,
  visible,
  status,
  pty,
  read,
  onAnswered,
  onShowClaude,
  inset,
}: {
  plan: Plan;
  visible: boolean;
  /** What the Claude that wrote it is doing. */
  status?: Status;
  /** That Claude's terminal; gone once its tab is closed. */
  pty?: number;
  /** Its screen, line by line (components/agent/shell.tsx). */
  read: () => string[];
  onAnswered: (next: Pick<Plan, "state" | "asked">) => void;
  onShowClaude?: () => void;
  /** Room kept on the right for the workspace window floating over the main view. */
  inset?: string;
}) {
  const doc = useMemo(() => parsePlan(plan.text), [plan.text]);
  // Not read while the tab is out of sight: it is the terminal's whole screen, every 400ms.
  const choices = useChoices(read, visible && plan.state !== "approved" && pty !== undefined);
  const [words, setWords] = useState("");
  const top = useRef<HTMLDivElement>(null);

  // Shifted sideways (the window opening beside it, the tab moved between the
  // window and the main view), WebKit repaints only some of the page's tiles,
  // and the rest shows where it used to be: a table split in two. Put on a
  // layer of its own for a frame, the page is painted whole again.
  const page = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = top.current;
    if (!el) return;
    let frame = 0;
    const seen = new ResizeObserver(() => {
      const art = page.current;
      if (!art) return;
      cancelAnimationFrame(frame);
      art.style.transform = "translateZ(0)";
      frame = requestAnimationFrame(() => (art.style.transform = ""));
    });
    seen.observe(el);
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  // A revised plan is read from its top.
  useEffect(() => {
    top.current?.scrollTo({ top: 0 });
  }, [plan.version]);

  const answer = async (c: Choice) => {
    if (pty === undefined) return;
    // Asked again at the moment of pressing: a key must never land in a
    // prompt that has moved on to something else.
    if (!planChoices(read())?.some((x) => x.n === c.n && x.input === c.input)) return;
    const said = words.replace(/\s*\n\s*/g, " ").trim();
    if (c.input && !said) return;
    await invoke("pty_write", { id: pty, data: String(c.n) });
    if (c.input) {
      // Its number opens the field; the words go in once it has.
      await sleep(250);
      await invoke("pty_write", { id: pty, data: said });
      await sleep(150);
      await invoke("pty_write", { id: pty, data: "\r" });
      setWords("");
    }
    onAnswered(c.input ? { state: "revising", asked: said } : { state: "approved" });
  };

  const { added, changed, removed } = doc.files;
  const yes = choices?.filter((c) => !c.input) ?? [];
  const change = choices?.find((c) => c.input);

  return (
    <div ref={top} className={cn("absolute inset-0 flex flex-col overflow-y-auto bg-paper", !visible && "hidden")} style={{ paddingRight: inset }}>
      <article ref={page} className="mx-auto w-full max-w-[920px] flex-1 px-10 pb-16 pt-9">
        <header className="mb-9">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Eyebrow className="text-accent">{plan.version > 1 ? `Plan · revision ${plan.version}` : "Plan"}</Eyebrow>
            <span className="flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-faint">
              {doc.steps ? (
                <span className="tnum">
                  {plan.steps?.length ? `${plan.steps.filter((s) => s.state === "done").length} of ${doc.steps} steps done` : `${doc.steps} steps`}
                </span>
              ) : null}
              {added + changed + removed ? (
                <span className="tnum">
                  {added + changed + removed} {added + changed + removed === 1 ? "file" : "files"}
                  {(["added", "changed", "removed"] as const).map((v) =>
                    doc.files[v] ? (
                      <span key={v} className="ml-1.5 font-semibold" style={{ color: TINT[v].ink }}>
                        {TINT[v].mark}
                        {doc.files[v]}
                      </span>
                    ) : null,
                  )}
                </span>
              ) : null}
              <span className="tnum">{doc.minutes} min read</span>
            </span>
            {plan.after ? (
              <span className="min-w-0 truncate text-[12px] text-muted-slate" title={plan.after}>
                for “{plan.after}”
              </span>
            ) : null}
          </div>
          <h1 className="mt-2.5 font-display text-[clamp(32px,3.2vw,46px)] font-normal leading-[1.02] tracking-[-0.018em] text-ink">{doc.title}</h1>
          {doc.lede ? <p className="mt-2.5 max-w-[720px] text-[17px] leading-relaxed text-on-surface-variant">{doc.lede}</p> : null}
        </header>
        {/* One hairline between sections, as between a level's blocks. */}
        <div className="flex flex-col [&>*+*]:mt-9 [&>*+*]:border-t [&>*+*]:border-border-gray [&>*+*]:pt-8">
          {doc.intro ? <Body text={doc.intro} /> : null}
          {doc.sections.map((s, i) => {
            const risky = /risk|watch|careful|caveat/i.test(s.title);
            return (
              <section key={i}>
                <Eyebrow className={cn("mb-3.5 block", risky && "text-clay-ink")}>{s.title}</Eyebrow>
                <Body text={s.body} marks={/step/i.test(s.title) && plan.steps?.length ? plan.steps : undefined} />
              </section>
            );
          })}
        </div>
        <OnTheBlueprint text={plan.text} since={plan.state === "approved" ? plan.approvedAt : undefined} done={status === "done"} />
        {plan.file ? (
          <p className="mt-10 font-mono text-[11px] text-faint" title={plan.file}>
            {plan.file.replace(/^\/(Users|home)\/[^/]+/, "~")}
          </p>
        ) : null}
      </article>

      {/* The question, at the foot of the doc it is about. */}
      <footer className="sticky bottom-0 border-t border-border-gray bg-paper/95 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-[920px] flex-col gap-2.5 px-10 py-3.5">
          {plan.state === "approved" ? (
            <Line dot="bg-[var(--color-diff-add-ink)]" text={
                status === "working"
                  ? "Accepted. Claude is building it."
                  : status === "waiting"
                    ? "Accepted. Claude needs you in its tab."
                    : "Accepted, and Claude has finished."
              } action={onShowClaude} />
          ) : choices ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto flex items-center gap-2 text-[13px] font-medium text-ink">
                  <span className="size-2 rounded-full bg-clay-ink" />
                  Build this plan?
                </span>
                {yes
                  .slice(1)
                  .reverse()
                  .map((c) => (
                    <Button key={c.n} onClick={() => void answer(c)}>
                      {c.label}
                    </Button>
                  ))}
                {yes[0] ? (
                  <Button variant="primary" onClick={() => void answer(yes[0])}>
                    {yes[0].label}
                  </Button>
                ) : null}
              </div>
              {change ? (
                <form
                  className="flex items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void answer(change);
                  }}
                >
                  <textarea
                    rows={1}
                    value={words}
                    onChange={(e) => {
                      setWords(e.target.value);
                      // Grows with what is typed, as Claude Code's prompt does, up to a scroll.
                      e.target.style.height = "auto";
                      e.target.style.height = `${e.target.scrollHeight + 2}px`;
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                      }
                    }}
                    placeholder={`${change.label}…`}
                    className="max-h-40 min-h-8 min-w-0 flex-1 resize-none border border-border-gray bg-card px-3 py-[7px] text-[13px] leading-[16px] text-ink placeholder:text-faint focus:border-border-strong focus:outline-none"
                  />
                  <Button type="submit" disabled={!words.trim()}>
                    Send
                  </Button>
                </form>
              ) : null}
            </>
          ) : plan.state === "revising" || status === "working" ? (
            <Line dot="bg-amber-ink" text={plan.asked ? `Asked: “${plan.asked}”. Claude is revising the plan.` : "Claude is revising the plan."} action={onShowClaude} />
          ) : (
            <Line dot="bg-border-strong" text={pty === undefined ? "Claude's tab is closed." : "Not accepted yet. Claude's tab has the conversation."} action={onShowClaude} />
          )}
        </div>
      </footer>
    </div>
  );
}

/** Every diagram box the plan tied to a blueprint section (its `section`, an id path), with what the plan does to it. */
function plannedSections(text: string): { label: string; section: string; change?: string }[] {
  return pieces(text).flatMap((p) => {
    if (p.kind !== "figure" || p.lang !== "diagram") return [];
    try {
      const v = JSON.parse(p.body) as { boxes?: Loose[] };
      return (v.boxes ?? []).filter((b) => str(b.section)).map((b) => ({ label: str(b.label) ?? str(b.id) ?? "", section: str(b.section)!, change: str(b.change) }));
    } catch {
      return [];
    }
  });
}

/**
 * A plan with no diagram tied to the blueprint still names its files: each one the
 * blueprint already explains lands on the section that explains it most closely.
 */
function filedSections(text: string, blueprint: BuiltBlueprint): { label: string; section: string; change?: string }[] {
  const cited = citations(blueprint.L0);
  const root = blueprint.RUN.root?.replace(/\/$/, "");
  const seen = new Set<string>();
  return pieces(text).flatMap((p) => {
    if (p.kind !== "figure" || p.lang !== "files") return [];
    return fileLines(p.body).flatMap((f) => {
      const path = (root && f.path.startsWith(`${root}/`) ? f.path.slice(root.length + 1) : f.path).replace(/^\.?\//, "");
      const by = (cited.get(path) ?? []).slice().sort((a, b) => b.path.length - a.path.length)[0];
      const section = by?.path.join("/");
      if (!section || seen.has(section)) return [];
      seen.add(section);
      return [{ label: path.slice(path.lastIndexOf("/") + 1), section, change: f.verdict === "removed" ? "gone" : "changed" }];
    });
  });
}

/**
 * Where the plan lands on the blueprint, each part a way to its level; and once
 * the plan is built, what the blueprint's updates actually redid beside what the
 * plan said it would touch, so a plan that quietly grew, or missed a part,
 * is visible without reading the diff.
 */
function OnTheBlueprint({ text, since, done }: { text: string; since?: number; done: boolean }) {
  const blueprint = useMaybeBlueprint();
  const planned = useMemo(() => {
    const drawn = plannedSections(text);
    return drawn.length || !blueprint ? drawn : filedSections(text, blueprint);
  }, [text, blueprint]);
  const [touched, setTouched] = useState<{ id: string; title: string }[] | null>(null);
  useEffect(() => {
    if (!blueprint || !done || since === undefined) return;
    let live = true;
    apiFetch(`/api/diff?blueprint=${encodeURIComponent(blueprint.name)}&turns=1`)
      .then((r) => r.json())
      .then((j: { turns?: { at: string; sections?: { id: string; title: string }[] }[] }) => {
        if (!live) return;
        const after = (j.turns ?? []).filter((t) => Date.parse(t.at) >= since);
        setTouched(after.length ? [...new Map(after.flatMap((t) => t.sections ?? []).map((s) => [s.id, s])).values()] : null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [blueprint, done, since]);
  if (!blueprint || !planned.length) return null;
  const pathOf = (section: string) => (blueprint.nodeAt(section.split("/")) ? section.split("/") : findSection(blueprint, section));
  const trail = (path: string[]) => path.map((_, i) => blueprint.nodeAt(path.slice(0, i + 1))?.title ?? path[i]).join(" › ");
  const resolved = planned.map((p) => ({ ...p, path: pathOf(p.section) }));
  // A planned section counts as touched when it, or a section inside it, was redone.
  const hit = (path: string[]) => touched?.some((t) => path.includes(t.id) || blueprint.nodeAt(path)?.children?.some(function inside(c): boolean { return c.id === t.id || (c.children ?? []).some(inside); }));
  const changing = resolved.filter((p) => p.path && p.change);
  const unplanned = touched?.filter((t) => !resolved.some((p) => p.path?.includes(t.id))) ?? [];
  return (
    <section className="mt-9 border-t border-border-gray pt-8">
      <Eyebrow className="mb-3.5 block">On the blueprint</Eyebrow>
      <ul className="flex flex-col gap-1 text-[13px]">
        {resolved.map((p) => (
          <li key={p.label + p.section} className="flex items-baseline gap-2">
            <span className="w-[140px] shrink-0 truncate text-ink">{p.label}</span>
            {p.path ? (
              <button type="button" onClick={() => goTo(p.path!)} className="min-w-0 cursor-pointer truncate text-accent hover:underline">
                {trail(p.path)}
              </button>
            ) : (
              <span className="text-faint">no section {p.section}</span>
            )}
            {touched && p.path && p.change ? (
              <span className={cn("ml-auto shrink-0 text-[12px]", hit(p.path) ? "text-accent" : "text-amber-ink")}>{hit(p.path) ? "touched" : "planned, not touched"}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {touched && unplanned.length ? (
        <p className="mt-3 text-[12.5px] text-amber-ink">
          Also changed, not in the plan:{" "}
          {unplanned.map((t, i) => (
            <span key={t.id}>
              {i ? ", " : ""}
              {t.title}
            </span>
          ))}
        </p>
      ) : null}
      {touched && changing.length && changing.every((p) => hit(p.path!)) && !unplanned.length ? <p className="mt-3 text-[12.5px] text-accent">Built as planned: every part it named changed, and nothing else.</p> : null}
    </section>
  );
}

function Line({ dot, text, action }: { dot: string; text: string; action?: () => void }) {
  return (
    <div className="flex items-center gap-2 text-[13px] text-on-surface-variant">
      <span className={cn("size-2 shrink-0 rounded-full", dot)} />
      <span className="mr-auto min-w-0">{text}</span>
      {action ? (
        <Button variant="ghost" onClick={action}>
          Show Claude
        </Button>
      ) : null}
    </div>
  );
}

/** A section's words and pictures, in order; the Steps with Claude's marks on them once it builds the plan. */
function Body({ text, marks }: { text: string; marks?: StepMark[] }) {
  return (
    <div className="flex flex-col gap-6">
      {pieces(text).map((p, i) =>
        p.kind === "figure" ? (
          <Figure key={i} lang={p.lang} body={p.body} />
        ) : (
          <div key={i} className="doc-prose plan-prose max-w-[760px]">
            <Markdown remarkPlugins={[remarkGfm]} components={marks ? marked(p.text, marks) : undefined}>
              {p.text}
            </Markdown>
          </div>
        ),
      )}
    </div>
  );
}

/** Each numbered step with its mark, found by the number its own line starts with. */
function marked(text: string, marks: StepMark[]): Components {
  const lines = text.split("\n");
  return {
    li({ node, children }) {
      const n = Number(lines[(node?.position?.start.line ?? 0) - 1]?.match(/^(\d+)[.)]\s/)?.[1]);
      const m = marks.find((s) => s.n === n);
      return (
        <li data-state={m?.state}>
          {children}
          {m?.state === "doing" ? <span className="ml-2 inline-block text-[11px] font-medium text-amber-ink">In progress</span> : null}
          {m?.state === "skipped" ? <span className="ml-2 inline-block text-[13px] text-faint">skipped{m.note ? ` — ${m.note}` : ""}</span> : null}
        </li>
      );
    },
  };
}

/** A fence drawn as the blueprint draws its blocks; one that does not parse is shown as written. */
function Figure({ lang, body }: { lang: string; body: string }) {
  if (lang === "files") {
    const lines = fileLines(body);
    if (lines.length) return <Files lines={lines} />;
  } else {
    const drawn = figureOf(lang, body);
    if (drawn) return drawn;
  }
  return (
    <div className="doc-prose">
      <pre>{body}</pre>
    </div>
  );
}

type Loose = Record<string, unknown>;
const isObj = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
const objs = (v: unknown) => (Array.isArray(v) ? v.filter(isObj) : []);

const CHANGE: Record<string, Exclude<Verdict, "untouched">> = {
  new: "added",
  added: "added",
  add: "added",
  changed: "changed",
  change: "changed",
  edit: "changed",
  edited: "changed",
  gone: "removed",
  removed: "removed",
  deleted: "removed",
};
const LEGEND = { added: "green is new", changed: "amber changes", removed: "red goes" } as const;

function figureOf(lang: string, body: string): React.ReactNode {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  if (lang === "diagram") {
    const raw = objs(v.boxes).filter((b) => str(b.id));
    if (!raw.length) return null;
    // Placed in a row when the plan left out where: still a picture. A grid
    // counted from 1 would leave an empty first column and row, drawn as room.
    const at = (n: unknown, i: number) => (typeof n === "number" ? n : i);
    const col0 = Math.min(...raw.map((b, i) => at(b.col, i)));
    const row0 = Math.min(...raw.map((b) => at(b.row, 0)));
    const boxes: (DiagramBox & { verdict: Verdict })[] = raw.map((b, i) => ({
      id: str(b.id)!,
      label: str(b.label) ?? str(b.id)!,
      sub: str(b.sub),
      col: at(b.col, i) - col0,
      row: at(b.row, 0) - row0,
      verdict: CHANGE[str(b.change)?.toLowerCase() ?? ""] ?? "untouched",
    }));
    const of = new Map(boxes.map((b) => [b.id, b.verdict]));
    const arrows: (DiagramArrow & { verdict: Verdict })[] = objs(v.arrows)
      .filter((a) => of.has(str(a.from) ?? "") && of.has(str(a.to) ?? ""))
      .map((a) => {
        const ends = [of.get(str(a.from)!), of.get(str(a.to)!)];
        // A line to something new is new, and one to something going goes with it.
        const verdict =
          CHANGE[str(a.change)?.toLowerCase() ?? ""] ?? (ends.includes("added") ? "added" : ends.includes("removed") ? "removed" : "untouched");
        return { from: str(a.from)!, to: str(a.to)!, label: str(a.label), verdict };
      });
    const block: Extract<Anatomy, { kind: "diagram" }> = { kind: "diagram", caption: str(v.caption) ?? "", boxes, arrows };
    const shown = (["added", "changed", "removed"] as const).filter((k) => boxes.some((b) => b.verdict === k) || arrows.some((a) => a.verdict === k));
    // Nothing marked as changing: drawn plainly, not as a picture of nothing happening.
    if (!shown.length) return <ExplainedBlock block={block} />;
    return (
      <DiagramDiff
        block={block}
        boxes={boxes.map((b): PartDiff => ({ key: b.id, verdict: b.verdict }))}
        arrows={arrows.map((a): PartDiff => ({ key: `${a.from}→${a.to}`, verdict: a.verdict }))}
        legend={shown.map((k) => LEGEND[k]).join(" · ")}
      />
    );
  }
  if (lang === "screen") {
    // A heading or a line of text is as often written with `text` as with
    // `label`, and a first heading is often the screen's title again.
    const title = str(v.title) ?? "";
    const items = objs(v.items)
      .filter((it) => str(it.label) ?? str(it.text))
      .filter((it, i) => !(i === 0 && it.type === "heading" && (str(it.label) ?? str(it.text)) === title))
      .map((it) => ({
        type: (["heading", "text", "field", "choice", "button", "list", "image"].includes(str(it.type) ?? "") ? str(it.type) : "text") as Extract<Explained, { kind: "screen" }>["items"][number]["type"],
        label: (str(it.label) ?? str(it.text))!,
        note: str(it.note),
      }));
    if (!items.length) return null;
    return (
      <ExplainedBlock
        block={{ kind: "screen", title: str(v.title) ?? "", caption: str(v.caption), device: v.device === "phone" ? "phone" : "web", route: str(v.route), items }}
      />
    );
  }
  if (lang === "sequence") {
    const actors = Array.isArray(v.actors) ? v.actors.map(str).filter((a): a is string => Boolean(a)) : [];
    const rows = objs(v.rows)
      .filter((r) => actors.includes(str(r.from) ?? "") && actors.includes(str(r.to) ?? ""))
      .map((r) => ({ from: str(r.from)!, to: str(r.to)!, label: str(r.label) ?? "", note: str(r.note), state: "derived" as const }));
    if (actors.length < 2 || !rows.length) return null;
    return <ExplainedBlock block={{ kind: "sequence", caption: str(v.caption), actors, rows }} />;
  }
  if (lang === "table") {
    const columns = Array.isArray(v.columns) ? v.columns.map((c) => str(c) ?? "") : [];
    const rows = Array.isArray(v.rows) ? v.rows.filter(Array.isArray).map((r: unknown[]) => r.map((c) => str(c) ?? "")) : [];
    if (!columns.length) return null;
    return <ExplainedBlock block={{ kind: "table", caption: str(v.caption), columns, rows, state: "derived" }} />;
  }
  return null;
}

/** The files a plan touches, marked as the blueprint marks a diff. */
function Files({ lines }: { lines: FileLine[] }) {
  return (
    <ul className="max-w-[860px] overflow-hidden border border-border-gray bg-card">
      {lines.map((f, i) => {
        const t = TINT[f.verdict];
        return (
          <li key={i} className="flex items-baseline gap-3 border-b border-border-gray px-4 py-2.5 last:border-b-0">
            <span aria-label={WORD[f.verdict]} className="w-3 shrink-0 text-center font-mono text-[14px] font-bold" style={{ color: t.ink }}>
              {t.mark}
            </span>
            {/* A long path keeps its end, the file's own name, and leaves the reason room. */}
            <span title={f.path} className={cn("max-w-[55%] shrink-0 font-mono text-[12.5px] break-all text-ink", f.verdict === "removed" && "line-through")}>
              {f.path.length > 60 ? `…${f.path.slice(-59)}` : f.path}
            </span>
            {f.why ? <span className="min-w-0 flex-1 text-[13.5px] leading-snug text-on-surface-variant">{f.why}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}
