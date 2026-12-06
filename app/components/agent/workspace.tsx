"use client";

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useMotionValue } from "motion/react";
import { AgentIcon, CLAUDE, TerminalIcon, agentById, useAgents } from "@/components/agent/agents";
import { keys } from "@/components/ui/button";
import { useBlueprint } from "@/components/blueprint/blueprint-context";
import { Menu } from "@/components/ui/menu";
import { Shell } from "@/components/agent/shell";
import { Preview } from "@/components/preview/preview";
import { PlanView, type Plan } from "@/components/agent/plan";
import { FileTab } from "@/components/agent/file-tab";
import { DiffTab, setDiffFile, useDiffFile } from "@/components/review/diff-file";
import { Held } from "@/components/agent/held";
import { Offer } from "@/components/agent/phone-offer";
import { StatusDot, DOT } from "@/components/agent/status-dot";
import { Strip, inFront } from "@/components/agent/strip";
import { PhoneIcon, iconOf } from "@/components/agent/tab-icons";
import { useTabStatus } from "@/components/agent/tab-status";
import { useTurnFollowing } from "@/components/agent/turn-following";
import { OFFER_KEY, PARKED_KEY, SITE_KEY, claimPort, firstOpening, offered, storedSite, useSavedSessions } from "@/components/agent/workspace-storage";
import { agentHeading, type Project, type Tab } from "@/components/agent/workspace-tab";
import { dragWidth, storedWidth } from "@/components/agent/workspace-width";
import { Device, PLATFORM, type Platform } from "@/components/preview/device";
import { onHand, onOpenClaude, paste, prompt, retarget, section, tabEnded, tabStarted } from "@/lib/agent/context";
import { SHOW_BLUEPRINT, TOGGLE, setWorkspaceOpen } from "@/lib/agent/workspace-toggle";
import { useLocation } from "@/components/chrome/crumbs";
import { DROP_TARGET, DropMarker, BlueprintIcon, NewTab, OPEN_BLANK, OPEN_PREVIEW, TAB_OPENED, TAB_STRIP, TabClose, TabLabel, openInTab, show as showTab, tabLook, tabTitle, useDropOn } from "@/components/chrome/tabs";
import { closeTab, justOpened, selectTab, useTabs } from "@/lib/client/tabs";
import { findAddress, findQuestion, findTaken, hostOf, previewOf, type Call } from "@/lib/agent/preview";
import { readSettings } from "@/lib/client/settings";
import { onCreditChanged, readCredit } from "@/lib/client/credit";
import { onClosed } from "@/lib/client/open-projects";
import { cn, sleep } from "@/lib/client/utils";
import { useDesktop, useMac } from "@/lib/client/platform";
import { GAP, STATUSBAR, TITLEBAR } from "@/lib/client/layout";
import { useRailWidth } from "@/lib/client/rail";
import { InTabSlot, inTabSlot, setMainStrip } from "@/components/chrome/tab-slot";
import { apiFetch, currentHost } from "@/lib/client/api-fetch";

/**
 * The workspace: one window, floating over the blueprint's right edge, with a row
 * of tabs. Every tab is a terminal — the user's shell on a pty in the open
 * blueprint's checkout (components/agent/shell.tsx) — opened straight into a coding agent
 * (components/agent/agents.tsx) or as a plain shell, from the `+` menu. Quitting the
 * agent leaves the shell, in the same folder, and the strip under the terminal
 * starts one again. A tab's label says what is in front: Claude, another
 * agent, or the shell.
 *
 * Blueprint context goes to a tab running Claude (lib/agent/context.ts): the strip shows
 * what is waiting for its next prompt and what has gone.
 *
 * It floats rather than docks, and its width gives way to the window's. The
 * blueprint keeps clear of it, as a plan does: its level is laid out in what the
 * window leaves (--workspace-inset), so nothing is hidden under it. Hiding it, or switching
 * tabs, never ends a program; a tab ends when it is closed or its shell exits.
 * Tabs belong to the project they were opened in.
 *
 * Besides terminals, a tab can be the project running: a Preview of its web
 * app (components/preview/preview.tsx), or its phone app on the Android emulator or
 * the iOS Simulator (components/preview/device.tsx). When a project with a web dev
 * server opens, its server starts and the Preview opens, showing the page once
 * the server prints its address. The server's terminal has no tab of its own:
 * it is drawn in the Preview's, which switches between the page and it. A project
 * with a phone app is offered its simulator, once; nothing is installed for
 * one until the user asks. Claude reaches the preview through the app's MCP
 * server (src-tauri/src/mcp.rs), and this is where its calls find the right
 * project's preview.
 *
 * A plan Claude writes in plan mode opens in a tab of its own, as a short
 * design doc it can be accepted from (components/agent/plan.tsx): in the main view
 * beside the window, where Claude is, so the two are read side by side.
 *
 * A tab can be dragged out of the window onto the blueprint, into the main view:
 * there it takes the blueprint's place, with a strip of its own whose first tab is
 * the blueprint, and it is dragged back the same way. A tab is the same tab in
 * either place: it is moved, never started again.
 */


/** Polls for something to exist, giving up after `ms`. */
async function until<T>(get: () => T | undefined, ms: number): Promise<T> {
  for (let waited = 0; waited < ms; waited += 100) {
    const v = get();
    if (v) return v;
    await sleep(100);
  }
  throw new Error("The preview did not open in time.");
}

/** Tab keys, unique for the app's life. */
let nextKey = 1;

/** Sent to a Claude moved off Blueprint credit after a call was refused, so its turn goes on. */
const CARRY_ON = "Blueprint credit ran out partway through. You're on my own Claude Code now: carry on where you left off.";


/** `url` as this computer reaches it, for a Claude on the SSH host `host`: its localhost is the host's,
 * reached through a port here (src-tauri/src/ssh.rs). Any other address is the web's, the same from both. */
async function fromHost(host: string, url: string): Promise<string> {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/;
  const full = /^https?:\/\//.test(url) ? url : local.test(url) ? `http://${url}` : null;
  if (!full) return url;
  const at = new URL(full);
  if (!local.test(at.host) || !at.port) return url;
  at.port = String(await invoke<number>("ssh_forward", { host, port: Number(at.port) }));
  at.hostname = "localhost";
  return at.toString();
}

export function Workspace() {
  const blueprint = useBlueprint();
  const here = blueprint.RUN.root ?? "";
  // The section in front (components/chrome/tabs.tsx), which every prompt to Claude
  // here is told about without being shown (src-tauri/src/claude.rs, place).
  const { path, crumbs } = useLocation();
  const blueprintState = useTabs(blueprint.name);
  const blueprintTabs = blueprintState?.tabs ?? [{ id: 0, path }];
  const blueprintActive = blueprintState?.active ?? 0;
  // A part dragged off the blueprint onto this strip (components/blueprint/canvas.tsx).
  const drop = useDropOn("main");
  const titleOf = (p: string[], file?: string) => tabTitle(blueprint.nodeAt, p, file);
  const desktop = useDesktop();
  const onMac = useMac();
  // Hidden once it has slid away, so it takes no clicks and no focus.
  const [settled, setSettled] = useState(true);
  const [open, setOpen] = useState(false);
  // Safe to read during render: nothing is drawn until a tab is opened.
  const [width, setWidth] = useState(storedWidth);
  const [tabs, setTabs] = useState<Tab[]>([]);
  // The tab last in view, per project.
  const [active, setActive] = useState<Record<string, number>>({});
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // The tab in the main view, per project; none, or one moved away, is the blueprint.
  const [front, setFront] = useState<Record<string, number | null>>({});
  const mine = tabs.filter((t) => t.cwd === here);
  const panel = mine.filter((t) => !t.main && !t.dev);
  const docked = mine.filter((t) => t.main && !t.dev);
  const current = panel.find((t) => t.key === active[here]) ?? panel.at(-1);
  const upFront = docked.find((t) => t.key === front[here]);
  // A blueprint tab just opened (a file from the palette, a level in a new tab) comes
  // to the front, over any tab docked here, as clicking a blueprint tab does.
  const seenBlueprintTabs = useRef<{ blueprint: string; ids: Set<number> } | null>(null);
  useEffect(() => {
    const seen = seenBlueprintTabs.current;
    if (seen?.blueprint === blueprint.name && !seen.ids.has(blueprintActive)) setFront((f) => ({ ...f, [here]: null }));
    seenBlueprintTabs.current = { blueprint: blueprint.name, ids: new Set((blueprintState?.tabs ?? []).map((t) => t.id)) };
  }, [blueprint.name, blueprintActive, blueprintState, here]);
  // Where tab bodies are drawn: the window's and the main view's.
  const [panelSlot, setPanelSlot] = useState<HTMLElement | null>(null);
  const [mainSlot, setMainSlot] = useState<HTMLElement | null>(null);
  const mainPane = useRef<HTMLElement>(null);
  const rail = useRailWidth();
  const hasDocked = docked.length > 0;
  useEffect(() => {
    setMainStrip(hasDocked);
    return () => setMainStrip(false);
  }, [hasDocked]);
  /** The tab whose name is being typed over. */
  const [naming, setNaming] = useState<number | null>(null);
  const nameKept = useRef(true);
  const [dragging, setDragging] = useState<{ key: number; x: number; y: number; to: "main" | "panel" } | null>(null);
  const { agents, others, main: mainAgent } = useAgents();
  const main = mainAgent.id;
  const aside = useRef<HTMLElement>(null);
  // Where the closed window's dots were dragged to, kept while it opens and closes.
  const dotsX = useMotionValue(0);
  const dotsY = useMotionValue(0);
  const dotsMoved = useRef(false);
  // Text waiting to be pasted into a new tab's agent once it is up, by tab;
  // sent, not only pasted, when it carries a question.
  const [toPaste, setToPaste] = useState<Record<number, { text: string; send: boolean }>>({});

  const patch = (key: number, next: Partial<Tab>) =>
    setTabs((all) => all.map((x) => (x.key === key ? { ...x, ...next } : x)));

  const show = useCallback((next: boolean) => setOpen(next), []);
  useEffect(() => {
    setWorkspaceOpen(open);
    return () => setWorkspaceOpen(false);
  }, [open]);

  const add = useCallback(
    (start: string | null, extra?: Partial<Tab>, behind?: boolean) => {
      const key = nextKey++;
      const cwd = extra?.cwd ?? here;
      const host = cwd === here ? currentHost() : undefined;
      // A Preview opens in the main view, not beside Claude in the window.
      const main = extra?.main ?? extra?.kind === "preview";
      setTabs((t) => [...t, { key, kind: "shell", start, ran: start, title: "terminal", cwd, host, live: false, busy: false, main, ...extra }]);
      if (behind) return key;
      if (main) setFront((f) => ({ ...f, [cwd]: key }));
      // A dev server is drawn in its Preview, never in the window.
      else if (!extra?.dev) {
        setActive((a) => ({ ...a, [cwd]: key }));
        if (cwd === here) show(true);
      }
      return key;
    },
    [here, show],
  );

  useSavedSessions(tabs, add);

  // Each project's dev server address, once it has printed one; and how each
  // project is run, read when it is first opened.
  const [servers, setServers] = useState<Record<string, string>>({});
  // The projects whose Preview shows the dev server's terminal, not the page.
  const [serverShown, setServerShown] = useState<Record<number, boolean>>({});
  // The Preview of a project not in front, drawn out of sight for a screenshot
  // (components/preview/preview.tsx); put back once the picture has surely been taken.
  const [staged, setStaged] = useState<number | null>(null);
  const unstage = useRef<number | undefined>(undefined);
  // A yes-or-no question each project's dev server is waiting on, asked in its Preview.
  const [asking, setAsking] = useState<Record<string, string | undefined>>({});
  const [projects, setProjects] = useState<Record<string, Project>>({});
  const [offers, setOffers] = useState<Record<string, boolean>>({});
  const tabsNow = useRef(tabs);
  const projectsNow = useRef(projects);
  const serversNow = useRef(servers);
  useEffect(() => {
    projectsNow.current = projects;
    serversNow.current = servers;
    tabsNow.current = tabs;
    // Past every tab open: a hot reload starts the counter again, but not the tabs.
    for (const t of tabs) if (t.key >= nextKey) nextKey = t.key + 1;
  });

  // The Preview last in view, per project: the one an agent is first given, and the one
  // brought back when a project's Preview is asked for.
  const lastPreview = useRef<Record<string, number>>({});
  // The Previews each agent has used, by its tab's pty, the latest last; let
  // go of once that tab is closed.
  const claims = useRef<Record<number, number[]>>({});
  useEffect(() => {
    for (const t of [current, upFront]) if (t?.kind === "preview") lastPreview.current[t.cwd] = t.key;
  });
  const previewTab = (root: string) => {
    const all = tabsNow.current.filter((x) => x.kind === "preview" && x.cwd === root);
    return all.find((x) => x.key === lastPreview.current[root]) ?? all.at(-1);
  };

  // When the user last moved, clicked, typed or scrolled anywhere in the app.
  const stirred = useRef(0);
  useEffect(() => {
    const at = () => (stirred.current = Date.now());
    at();
    const kinds = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
    for (const k of kinds) window.addEventListener(k, at, { capture: true, passive: true });
    return () => {
      for (const k of kinds) window.removeEventListener(k, at, { capture: true });
    };
  }, []);
  /**
   * Whether a tab Claude is working in (or the dev server's Preview) may take
   * the view: when it is in view already, when the main view shows a Preview
   * that agent drives, or when the user is away (in another app, or still for
   * two minutes). Otherwise the user is reading something, which stays in
   * front, and the tab works behind it with a dot saying so.
   */
  const mayShow = (root: string, key?: number, agent?: number) =>
    root === here &&
    (!document.hasFocus() ||
      Date.now() - stirred.current > 120_000 ||
      (key !== undefined && (upFront?.key === key || (open && current?.key === key))) ||
      (agent !== undefined && upFront?.kind === "preview" && !!claims.current[agent]?.includes(upFront.key)));
  // The tabs Claude has just used out of the user's view, for the dot on each.
  const [driven, setDriven] = useState<Record<number, boolean>>({});
  const undrive = useRef<Record<number, number>>({});
  const drive = (key: number) => {
    setDriven((d) => (d[key] ? d : { ...d, [key]: true }));
    clearTimeout(undrive.current[key]);
    undrive.current[key] = window.setTimeout(() => setDriven((d) => {
        const { [key]: gone, ...rest } = d;
        return gone ? rest : d;
      }), 5000);
  };

  /**
   * A project's dev server, started when it has a web app and none runs: the
   * one asked for, else the one last switched to, else the one it opens first.
   * Not over an address something else pointed the Preview at.
   */
  const starting = useRef(new Set<string>());
  /** The SSH host each project opened here is on, by its root; none for this computer's. */
  const sshHostOf = useRef<Record<string, string | undefined>>({});
  const startDev = useCallback(
    (root: string, dir?: string, force?: boolean, port?: number) => {
      const sites = projectsNow.current[root]?.web ?? [];
      if (!sites.length) return;
      // Forced, by the user's own pick: whatever runs is being replaced.
      if (!force && (!readSettings().devServer || serversNow.current[root] || tabsNow.current.some((x) => x.dev && x.cwd === root))) return;
      const want = dir ?? storedSite(root);
      const site = sites.find((x) => x.dir === want) ?? sites[0];
      // On a port of its own, for a server whose usual one another project holds:
      // PORT is what most dev servers listen on when it is set.
      const open = (run: string) => add(null, { run, dev: true, site: site.dir, label: "dev server", cwd: root });
      const host = sshHostOf.current[root] ?? null;
      const withPort = (n: number) => invoke<string>("pty_with_env", { name: "PORT", value: String(n), command: site.run, host }).then(open);
      if (port !== undefined) return void withPort(port);
      const slot = `${root}|${site.dir}`;
      if (starting.current.has(slot)) return;
      starting.current.add(slot);
      void claimPort(root, site.dir, (n) => invoke<boolean>("port_free", { port: n, host }).catch(() => true))
        .then((n) => (n === undefined ? open(site.run) : withPort(n)))
        .finally(() => starting.current.delete(slot));
    },
    [add],
  );

  /** A project's Preview tab, the one last in view or the one keyed: brought to the front, or
   * opened; `behind`, it is only opened, and whatever the user is reading stays in front. */
  const preview = useCallback(
    (root: string, key?: number, behind?: boolean) => {
      const open = key === undefined ? previewTab(root) : tabsNow.current.find((x) => x.key === key);
      if (!open) {
        // Closing the last Preview stopped the dev server; a new one starts it again.
        startDev(root);
        return add(null, { kind: "preview", title: "Preview", cwd: root }, behind);
      }
      setServerShown((s) => ({ ...s, [open.key]: false }));
      if (behind) return open.key;
      if (open.main) setFront((f) => ({ ...f, [root]: open.key }));
      else {
        setActive((a) => ({ ...a, [root]: open.key }));
        if (root === here) show(true);
      }
      return open.key;
    },
    [add, here, show, startDev],
  );
  useEffect(() => {
    const open = () => {
      // The dev server stops with a project's last Preview, so a new one starts it again.
      startDev(here);
      add(null, { kind: "preview", title: "Preview", cwd: here });
    };
    window.addEventListener(OPEN_PREVIEW, open);
    return () => window.removeEventListener(OPEN_PREVIEW, open);
  }, [add, here, startDev]);
  useEffect(() => {
    const open = () => add(null, { kind: "blank", title: "New tab", main: true });
    window.addEventListener(OPEN_BLANK, open);
    return () => window.removeEventListener(OPEN_BLANK, open);
  }, [add]);
  // A web link clicked anywhere in the app opens in a Preview tab of its own,
  // not the user's browser. Captured, so a handler that stops it still loses it.
  useEffect(() => {
    if (!desktop) return;
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button > 1) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || !/^https?:/.test(a.href) || new URL(a.href).origin === location.origin) return;
      e.preventDefault();
      e.stopPropagation();
      const made = add(null, { kind: "preview", title: "Preview", cwd: here });
      void until(() => previewOf(made), 8000)
        .then((p) => p.run({ op: "navigate", url: a.href }))
        .catch(() => {});
    };
    window.addEventListener("click", click, true);
    window.addEventListener("auxclick", click, true);
    return () => {
      window.removeEventListener("click", click, true);
      window.removeEventListener("auxclick", click, true);
    };
  }, [desktop, add, here]);

  /** This project's phone of a kind: brought to the front, or opened. */
  const phone = (platform: Platform) => {
    const open = mine.find((x) => x.kind === platform);
    if (!open) return add(null, { kind: platform, title: PLATFORM[platform].label });
    if (open.main) return setFront((f) => ({ ...f, [here]: open.key }));
    setActive((a) => ({ ...a, [here]: open.key }));
    show(true);
  };
  // Claude touching a phone: brought forward only where the user is reading nothing else.
  const touch = (platform: Platform) => {
    const open = mine.find((x) => x.kind === platform);
    if (!open) return;
    drive(open.key);
    if (mayShow(here, open.key)) phone(platform);
  };
  const touching = useRef(touch);
  useEffect(() => {
    touching.current = touch;
  });

  // A project opening for the first time this session: how it runs is read,
  // its dev server started with a Preview in front, and a phone app offered
  // its simulator. Opened for the first time ever, Claude starts in the window.
  const launched = useRef(new Set<string>());
  useEffect(() => {
    if (!desktop || !here || launched.current.has(here)) return;
    launched.current.add(here);
    const root = here;
    const host = currentHost();
    sshHostOf.current[root] = host;
    invoke<Project>("project_detect", { root, host: host ?? null })
      .then((p) => {
        projectsNow.current = { ...projectsNow.current, [root]: p };
        setProjects((all) => ({ ...all, [root]: p }));
        if (p.web.length && readSettings().devServer) {
          startDev(root);
          if (!tabsNow.current.some((x) => x.kind === "preview" && x.cwd === root)) add(null, { kind: "preview", title: "Preview", cwd: root });
        }
      })
      .catch(() => {})
      // After the Preview, so Claude is what the window shows; not over a conversation reopened from last time.
      .finally(() => {
        if (firstOpening(root) && !tabsNow.current.some((x) => x.kind === "shell" && x.cwd === root && !x.dev)) add(main, { cwd: root });
      });
  }, [desktop, here, add, startDev, main]);

  // The dev server's tab, read as it prints until it gives its address. Only
  // whole lines, so an address split across two reads is never taken short.
  const tails = useRef<Record<number, string>>({});
  const borrowed = useRef(new Set<number>());
  // Agents other than Claude have no hooks to say what they are doing, so it
  // is read off the terminal: printing is working, quiet is done, and a bell
  // asks for the user. Echoes of the user's own typing are not the agent's.
  const printed = useRef<Record<number, number>>({});
  const typed = useRef<Record<number, number>>({});
  const rang = useRef<Record<number, boolean>>({});
  const printing = useCallback((key: number, text: string) => {
    if (Date.now() - (typed.current[key] ?? 0) < 500) return;
    printed.current[key] = Date.now();
    // The bell that ends a title escape (ESC ] … BEL) is not a ring.
    if (text.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").includes("\x07")) rang.current[key] = true;
  }, []);
  const heard = (t: Tab, text: string) => {
    if (tails.current[t.key] === null) return;
    const tail = ((tails.current[t.key] ?? "") + text).slice(-4000);
    const q = findQuestion(tail) ?? undefined;
    setAsking((all) => (all[t.cwd] === q ? all : { ...all, [t.cwd]: q }));
    const whole = tail.slice(0, tail.lastIndexOf("\n") + 1);
    const taken = findAddress(whole) ? null : findTaken(whole);
    const url = taken ?? findAddress(whole);
    if (!url) {
      tails.current[t.key] = tail;
      return;
    }
    (tails.current as Record<number, string | null>)[t.key] = null;
    if (taken) return void portTaken(t, taken);
    moved.current.delete(t.cwd);
    void serve(t, url);
  };
  /** The Preview shows the dev server at `url`: on an SSH host, through a port here that reaches it (src-tauri/src/ssh.rs). */
  const serve = async (t: Tab, url: string) => {
    let shown = url;
    if (t.host) {
      const at = new URL(url);
      const port = Number(at.port || (at.protocol === "https:" ? 443 : 80));
      const here = await invoke<number>("ssh_forward", { host: t.host, port }).catch(() => null);
      if (here === null) return;
      at.hostname = "localhost";
      at.port = String(here);
      shown = at.toString();
    }
    setServers((all) => ({ ...all, [t.cwd]: shown }));
    preview(t.cwd, undefined, !mayShow(t.cwd, previewTab(t.cwd)?.key));
  };
  // Projects whose dev server was started again on a port of its own, once:
  // one that names its port itself fails there too, and is left to be read.
  const moved = useRef(new Set<string>());
  /** The dev server's port is already served. By the same project, started
   * elsewhere, that one is shown; by another project, never, since its page
   * would pass for this one's: this one starts again on a free port. Either
   * way this tab is kept past its exit so its error can be read. */
  const portTaken = async (t: Tab, url: string) => {
    borrowed.current.add(t.key);
    // Who serves a port on an SSH host is not asked: that one is taken for this project's.
    const owner = t.host ? null : await invoke<string | null>("port_owner", { port: +new URL(url).port }).catch(() => null);
    if (owner === null || owner === t.cwd || owner.startsWith(`${t.cwd}/`) || owner.startsWith(`${t.cwd}\\`)) return serve(t, url);
    if (moved.current.has(t.cwd)) return;
    moved.current.add(t.cwd);
    const port = await invoke<number>("free_port", { host: t.host ?? null }).catch(() => undefined);
    if (port === undefined) return;
    close(t.key);
    startDev(t.cwd, t.site, true, port);
  };

  // Claude's calls on the preview (src-tauri/src/mcp.rs): the project is the
  // one of the tab Claude runs in. A screenshot needs the preview on screen,
  // and so does a click or a key, to be real input (components/preview/preview.tsx).
  const latest = useRef({ here, shown: false });
  const answer = async ({ id, tab, cmd }: { id: number; tab: number; cmd: Call }) => {
    // Id 0 is the app's own call (a `web` act), which nobody waits on.
    const reply = (ok: boolean, value: unknown) => id && void invoke("preview_reply", { id, ok, value });
    try {
      const from = tabsNow.current.find((x) => x.pty === tab);
      const root = from?.cwd ?? latest.current.here;
      // A Claude on an SSH host names the host's own addresses.
      if (from?.host && cmd.op === "navigate") cmd = { ...cmd, url: await fromHost(from.host, cmd.url) };
      // The blueprint of the tab's own project, read on the server: no preview is involved.
      if (cmd.op === "blueprint") {
        const a = cmd.args;
        const q = new URLSearchParams({ root, tool: cmd.name.replace(/^blueprint_/, "") });
        if (a.query !== undefined) q.set("q", String(a.query));
        if (a.name !== undefined) q.set("name", String(a.name));
        if (a.file !== undefined) q.set("file", String(a.file));
        if (a.line !== undefined) q.set("line", String(a.line));
        const r = (await apiFetch(`/api/lookup?${q}`, undefined, from ? (from.host ?? null) : undefined).then((x) => x.json())) as { text: string };
        return reply(true, r.text);
      }
      if (cmd.op === "terminal") return reply(true, terminal(root, tab, cmd.args));
      const previews = () => tabsNow.current.filter((x) => x.kind === "preview" && x.cwd === root);
      // Each agent drives Previews of its own, so two sessions in a project
      // never move each other's page: its last one, else one nobody has.
      const own = () => (claims.current[tab] ?? []).filter((k) => previews().some((x) => x.key === k));
      const taken = (k: number) =>
        Object.entries(claims.current).some(([p, ks]) => +p !== tab && ks.includes(k) && tabsNow.current.some((x) => x.pty === +p));
      // Every Preview and the page in it: without this an agent sees only the
      // one it landed on, and takes the app for closed when it shows another page.
      const roster = (at?: number) =>
        previews()
          .map((x, i) => `${i + 1} ${previewOf(x.key)?.url() || "blank"}${x.key === at ? " (this call)" : taken(x.key) ? " (another agent's)" : ""}`)
          .join(", ");
      const n = cmd.tab ?? undefined;
      if (n !== undefined && !previews()[n - 1]) {
        const open = previews().length;
        throw new Error(
          `There is no Preview ${n}: this project has ${open || "no"} Preview tab${open === 1 ? "" : "s"} open${open ? ` (${roster()})` : ""}. Navigate with new_tab to open another.`,
        );
      }
      const free = [previewTab(root), ...previews()].find((x) => x && !taken(x.key));
      let key = n !== undefined ? previews()[n - 1].key : (own().at(-1) ?? free?.key);
      // A new tab beside a Preview already open, or the agent's own when all are
      // others'; with none, the first one opens below as before.
      if (previews().length && ((cmd.op === "navigate" && cmd.newTab) || key === undefined)) {
        const made = add(null, { kind: "preview", title: "Preview", cwd: root }, !mayShow(root, undefined, tab));
        await until(() => previewOf(made), 8000);
        key = made;
      }
      const claim = () => {
        if (key !== undefined && !taken(key)) claims.current[tab] = [...own().filter((k) => k !== key), key];
      };
      const which = () => {
        const all = previews();
        return all.length > 1 ? ` (in Preview ${all.findIndex((x) => x.key === key) + 1}; Previews: ${roster(key)})` : "";
      };
      let handle = previewOf(key);
      if (!handle) {
        const asked = cmd.op === "navigate" && hostOf(cmd.url) ? (/^https?:/.test(cmd.url) ? cmd.url : `http://${cmd.url}`) : undefined;
        // Anything else to navigate to is a page from the web, which needs no server.
        const web = cmd.op === "sign_in" || (cmd.op === "navigate" && !asked && !cmd.url.trim().startsWith("/"));
        if (!asked && !web && !servers[root] && !projects[root]?.web.length)
          throw new Error(
            "No preview is open for this project, and no dev server has printed an address. Start the dev server in a terminal tab, or navigate to its address, like http://localhost:3000.",
          );
        if (asked) setServers((all) => ({ ...all, [root]: asked }));
        preview(root, undefined, cmd.op !== "sign_in" && !mayShow(root, previewTab(root)?.key, tab));
        handle = await until(() => previewOf(previewTab(root)?.key), 8000);
        key = previewTab(root)?.key;
        claim();
        if (asked) return reply(true, `Opened ${asked} in the preview${which()}.`);
      }
      claim();
      if (key !== undefined) drive(key);
      const seen = cmd.op === "frame" || cmd.op === "sign_in" || (cmd.op === "agent" && cmd.name === "computer");
      // Signing in is the user's to do, so it comes to them; the rest happens behind
      // whatever they are reading: a screenshot staged out of sight, clicks and keys
      // done in the page (components/preview/tools.ts).
      if (seen && root === latest.current.here && (cmd.op === "sign_in" || mayShow(root, key, tab))) {
        const hidden = !latest.current.shown;
        preview(root, key);
        await sleep(hidden ? 520 : 80);
        // A window behind others draws no frames, so the slide in never runs:
        // it is put where it would have ended.
        if (document.visibilityState === "hidden" && aside.current) aside.current.style.transform = "none";
      } else if (cmd.op === "frame" && key !== undefined) {
        setStaged(key);
        clearTimeout(unstage.current);
        // The snapshot's own timeout (src-tauri/src/mcp.rs).
        unstage.current = window.setTimeout(() => setStaged(null), 10000);
        await sleep(80);
      }
      const out = await handle.run(cmd);
      // Named, so the agent can say `tab` from here on.
      if (cmd.op === "frame" && out && typeof out === "object") return reply(true, { ...out, url: `${(out as { url: string }).url}${which()}` });
      reply(true, typeof out === "string" ? out + which() : out);
    } catch (e) {
      reply(false, e instanceof Error ? e.message : String(e));
    }
  };
  /** A terminal's output, for an agent in tab `asker`: named, or the dev server's;
   * with the project's terminals listed, so it can ask for another. */
  const terminal = (root: string, asker: number, { name, lines = 200 }: { name?: string; lines?: number }) => {
    const all = tabsNow.current.filter((x) => x.cwd === root && x.kind === "shell" && x.pty !== undefined);
    const called = (x: Tab) => (x.dev ? "dev server" : nameOf(x));
    const listed = all.map((x) => `${called(x)}${x.pty === asker ? " (you)" : ""}`).join(", ");
    const want = name?.trim().toLowerCase();
    const t = want ? all.find((x) => called(x).toLowerCase() === want) : all.find((x) => x.dev);
    if (!t) throw new Error(`${want ? `No terminal called "${name}".` : "No dev server is running for this project."} Terminals: ${listed || "none"}.`);
    const out = (screens.current[t.key]?.(true) ?? []).join("\n").trimEnd().split("\n").slice(-Math.max(1, lines));
    return `Terminals: ${listed}.\n--- ${called(t)}, last ${out.length} lines ---\n${out.join("\n")}`;
  };

  // The latest of everything above, for a call that arrives between renders.
  const answering = useRef(answer);
  useEffect(() => {
    answering.current = answer;
    latest.current = { here, shown: open && panel.length > 0 };
  });
  useEffect(() => {
    if (!desktop) return;
    const off = listen<{ id: number; tab: number; cmd: Call }>("blueprint:preview", (e) => void answering.current(e.payload));
    const touched = listen<{ platform: Platform }>("blueprint:device-touch", (e) => touching.current(e.payload.platform));
    return () => {
      void off.then((f) => f());
      void touched.then((f) => f());
    };
  }, [desktop]);

  const select = useCallback(
    (key: number) => {
      if (tabsNow.current.find((x) => x.key === key)?.main) setFront((f) => ({ ...f, [here]: key }));
      else setActive((a) => ({ ...a, [here]: key }));
    },
    [here],
  );
  /** A tab in view, wherever it is: the window is opened for one of its own. */
  const bring = useCallback(
    (key: number) => {
      select(key);
      if (!tabsNow.current.find((x) => x.key === key)?.main) show(true);
    },
    [select, show],
  );

  // A plan whose tab was closed, by the Claude that wrote it: its line in
  // that terminal (components/agent/shell.tsx) opens it again.
  const closedPlans = useRef<Record<number, Plan>>({});
  // Each terminal's screen, for a plan's tab to read Claude Code's question off.
  const screens = useRef<Record<number, (all?: boolean) => string[]>>({});

  // A plan opens beside the Claude that wrote it: in the main view while
  // Claude is in the window, in the window while Claude is in the main view.
  // A revised plan takes the last one's place, in the same tab.
  const showPlan = (from: number, cwd: string, got: { text: string; file: string | null }) => {
    const had = tabsNow.current.find((x) => x.kind === "plan" && x.of === from);
    const last = had?.plan ?? closedPlans.current[from];
    const asked = last?.state === "revising" ? last.asked : undefined;
    // From a Claude the user is not with, it waits behind what they are reading:
    // that Claude's tab already says it needs them, and opening it brings the plan.
    const behind = !mayShow(cwd, from) && !mayShow(cwd, had?.key);
    placePlan(from, cwd, { ...got, version: (last?.version ?? 0) + 1, state: "open", after: asked }, behind);
  };
  /** The plan's tab, in front (unless `behind`): made again if it was closed. */
  const placePlan = (from: number, cwd: string, plan: Plan, behind?: boolean) => {
    const had = tabsNow.current.find((x) => x.kind === "plan" && x.of === from);
    delete closedPlans.current[from];
    const main = had ? !!had.main : !tabsNow.current.find((x) => x.key === from)?.main;
    const key = had?.key ?? nextKey++;
    if (had) patch(key, { plan });
    else setTabs((t) => [...t, { key, kind: "plan", start: null, ran: null, title: "Plan", cwd, live: false, busy: false, plan, of: from, main }]);
    if (behind) return drive(key);
    if (main) {
      setFront((f) => ({ ...f, [cwd]: key }));
      // The window would sit over the plan; opening Claude's tab again brings both back.
      if (cwd === latest.current.here) show(false);
    } else {
      setActive((a) => ({ ...a, [cwd]: key }));
      if (cwd === latest.current.here) show(true);
    }
  };
  /** A plan's tab closing keeps its plan; its Claude's closing lets it go. */
  const forgetPlan = (gone: Tab) => {
    if (gone.kind === "plan" && gone.of !== undefined && gone.plan) closedPlans.current[gone.of] = gone.plan;
    delete closedPlans.current[gone.key];
  };
  const reopenPlan = (from: number, cwd: string) => {
    const open = tabsNow.current.find((x) => x.kind === "plan" && x.of === from);
    if (open) return bring(open.key);
    const plan = closedPlans.current[from];
    if (plan) placePlan(from, cwd, plan);
  };
  // A Claude coming into view brings its open plan in front beside it.
  const inWindow = open ? current?.key : undefined;
  useEffect(() => {
    const plan = tabsNow.current.find((x) => x.kind === "plan" && x.of === inWindow);
    if (plan?.main) setFront((f) => ({ ...f, [plan.cwd]: plan.key }));
  }, [inWindow]);
  useEffect(() => {
    const plan = tabsNow.current.find((x) => x.kind === "plan" && x.of === upFront?.key);
    if (plan && !plan.main) bring(plan.key);
  }, [upFront?.key, bring]);
  /** A file a terminal named, in an editor tab in the main view: the one already open, or a new one. */
  const openFile = (cwd: string, file: string, line?: number, host?: string) => {
    const open = tabsNow.current.find((x) => x.kind === "file" && x.cwd === cwd && x.file === file && x.host === host);
    if (!open) return add(null, { kind: "file", title: file.slice(file.lastIndexOf("/") + 1), cwd, host, file, line, main: true });
    patch(open.key, { line });
    bring(open.key);
  };
  const planning = useRef(showPlan);
  const opening = useRef(openFile);
  useEffect(() => {
    planning.current = showPlan;
    opening.current = openFile;
  });

  useTurnFollowing({ tabs, setTabs, planning, opening, closedPlans, printed, rang, latest });

  // Claude tabs on Blueprint credit started again in place on the reader's own Claude Code, resuming
  // their conversations. A key changes, so its Shell remounts: the old Claude is stopped and the new
  // one launched. One whose call was refused is told to carry on, as its last prompt went unanswered.
  const toOwnClaude = (keys: number[], toCredit = false) => {
    const all = tabsNow.current.filter((x) => keys.includes(x.key) && !!x.credit !== toCredit && x.session);
    if (!all.length) return;
    const moved = new Map(all.map((x) => [x.key, nextKey++]));
    setTabs((tabs) =>
      tabs.map((x) => {
        // A plan's tab follows its Claude to the new key.
        if (x.of !== undefined && moved.has(x.of)) return { ...x, of: moved.get(x.of) };
        const key = moved.get(x.key);
        if (key === undefined) return x;
        if (x.pty !== undefined) tabEnded(x.pty);
        // Started in Claude even if it was run from the strip of a plain terminal: only a start resumes.
        return { ...x, key, pty: undefined, live: false, busy: false, status: undefined, credit: false, outOfCredit: false, offerOwn: false, offerCredit: false, start: CLAUDE.id, run: undefined, resume: x.session };
      }),
    );
    const refused = all.filter((x) => x.outOfCredit);
    if (refused.length)
      setToPaste((p) => ({ ...p, ...Object.fromEntries(refused.map((x) => [moved.get(x.key)!, { text: CARRY_ON, send: true }])) }));
    const follow = (m: Record<string, number | null>) =>
      Object.fromEntries(Object.entries(m).map(([cwd, k]) => [cwd, k != null ? (moved.get(k) ?? k) : k]));
    setActive((a) => follow(a) as typeof a);
    setFront((f) => follow(f) as typeof f);
  };
  const ownClaude = useRef(toOwnClaude);
  useEffect(() => {
    ownClaude.current = toOwnClaude;
  });
  // Choosing "Use my Claude Code" in Settings, or signing out, makes the open credit tabs ask to move: a Claude
  // started on the credit keeps its Bedrock settings for as long as it runs, whatever is chosen later, and
  // moving restarts it, so the reader says when. Choosing the credit again withdraws the ask.
  useEffect(
    () =>
      onCreditChanged(() => {
        void readCredit().then((c) => {
          if (!c) return;
          const offer = !(c.on && c.login);
          setTabs((all) =>
            all.map((t) => {
              if (t.credit) return !!t.offerOwn !== offer ? { ...t, offerOwn: offer } : t;
              const back = !offer && !!c.available && !!t.session;
              return !!t.offerCredit !== back ? { ...t, offerCredit: back } : t;
            }),
          );
        });
      }),
    [],
  );
  // With "Switch to my Claude Code" on in Settings, an idle tab moves by itself once the credit is used up.
  const idleOnCredit = JSON.stringify(tabs.filter((t) => t.credit && t.live && t.session && t.status !== "working").map((t) => [t.key, !!t.outOfCredit]));
  useEffect(() => {
    const idle: [number, boolean][] = JSON.parse(idleOnCredit);
    if (!idle.length) return;
    let stop = false;
    void readCredit().then((c) => {
      if (stop || !c?.fallback) return;
      // No meters: the proxy could not be reached, which is not the credit used up. A refused call is.
      const usedUp = !!c.on && !!c.login && !!c.meters && !c.relay;
      const keys = idle.filter(([, refused]) => refused || usedUp).map(([k]) => k);
      if (keys.length) ownClaude.current(keys);
    });
    return () => void (stop = true);
  }, [idleOnCredit]);
  // Claude Code prints the proxy's refusal (scripts/api/credit.mjs) as an API error, wrapped and styled.
  const creditTails = useRef<Record<number, string>>({});
  const watchCredit = (t: Tab, text: string) => {
    if (!t.credit || t.outOfCredit) return;
    const tail = ((creditTails.current[t.key] ?? "") + text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\s/g, "")).slice(-400);
    creditTails.current[t.key] = tail;
    if (tail.includes("creditforClaudeCodeisusedup")) {
      delete creditTails.current[t.key];
      patch(t.key, { outOfCredit: true });
    }
  };

  useTabStatus(tabs, desktop);

  // A new tab's agent is up once something is in front of its shell; give it
  // a moment to draw its prompt, then paste what was handed to it.
  useEffect(() => {
    const ready = tabs.filter((t) => t.busy && t.pty !== undefined && toPaste[t.key] !== undefined);
    if (!ready.length) return;
    const timer = setTimeout(() => {
      for (const t of ready) (toPaste[t.key].send ? prompt : paste)(t.pty!, toPaste[t.key].text);
      setToPaste((all) => {
        const rest = { ...all };
        for (const t of ready) delete rest[t.key];
        return rest;
      });
    }, 1500);
    return () => clearTimeout(timer);
  }, [tabs, toPaste]);

  // Where the reader is, kept beside every tab of this project, so whatever
  // runs Claude there can say "you are reading X" without a pick in the strip.
  const reading = `[Reading now: ${[blueprint.RUN.repo, ...crumbs.map((c) => c.title)].join(" › ")}]\n${section(blueprint, path).text}`;
  const terminals = JSON.stringify(tabs.filter((t) => t.cwd === here && t.pty !== undefined).map((t) => t.pty));
  useEffect(() => {
    for (const id of JSON.parse(terminals) as number[]) void invoke("context_where", { id, text: reading }).catch(() => {});
  }, [terminals, reading]);

  // Picks go to the tab in view if Claude runs there, else this project's
  // newest tab running it; with none, a pick opens a tab (lib/agent/context.ts).
  const claudeHere =
    (current?.live ? current.pty : undefined) ??
    (upFront?.live ? upFront.pty : undefined) ??
    mine.findLast((t) => t.live && t.pty !== undefined)?.pty ??
    null;
  useEffect(() => retarget(claudeHere), [claudeHere]);

  const close = useCallback(
    (key: number) => {
      const gone = tabs.find((x) => x.key === key);
      if (!gone) return;
      // The dev server goes with its project's last Preview.
      const last = gone.kind === "preview" && !tabs.some((x) => x !== gone && x.kind === "preview" && x.cwd === gone.cwd);
      const dev = last ? tabs.find((x) => x.dev && x.cwd === gone.cwd) : undefined;
      const rest = tabs.filter((x) => x.key !== key && x !== dev);
      // By key, from the latest tabs: a close after an await (portTaken) must not undo what changed meanwhile.
      setTabs((all) => all.filter((x) => x.key !== key && x.key !== dev?.key));
      // A stopped dev server's address answers no more: kept, a Preview opened
      // later would wait on it with no terminal to show why.
      const stopped = gone.dev ? gone : dev;
      if (stopped) {
        delete tails.current[stopped.key];
        borrowed.current.delete(stopped.key);
        setServers((all) => {
          const rest = { ...all };
          delete rest[stopped.cwd];
          return rest;
        });
        setAsking((all) => ({ ...all, [stopped.cwd]: undefined }));
      }
      forgetPlan(gone);
      if (gone.kind === "diff") setDiffFile(null);
      if (gone.pty !== undefined) tabEnded(gone.pty);
      if (dev?.pty !== undefined) tabEnded(dev.pty);
      // The neighbour in the same place takes over: in the window, whose last
      // one closing hides it; in the main view, where none left is the blueprint.
      const near = (x: Tab) => x.cwd === gone.cwd && !x.main === !gone.main && !x.dev;
      const group = tabs.filter(near);
      const left = rest.filter(near);
      const i = group.findIndex((x) => x.key === key);
      const next = left[Math.min(i, left.length - 1)]?.key;
      if (gone.main) {
        if (front[gone.cwd] === key) setFront((f) => ({ ...f, [gone.cwd]: next ?? null }));
      } else {
        if (active[gone.cwd] === key) setActive((a) => ({ ...a, [gone.cwd]: next ?? -1 }));
        if (!left.length && gone.cwd === here) show(false);
      }
    },
    [tabs, active, front, here, show],
  );

  // A file picked in the history panel (components/review/diff-file.tsx) reads
  // in one tab of the main view, as a file a terminal names does, named for the file.
  const diffFile = useDiffFile();
  const readingPath = diffFile?.path;
  useEffect(() => {
    if (!readingPath) return;
    const title = readingPath.slice(readingPath.lastIndexOf("/") + 1);
    const had = tabsNow.current.find((x) => x.kind === "diff");
    if (!had) return void add(null, { kind: "diff", title, cwd: here, main: true });
    patch(had.key, { title });
    bring(had.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on the panel's picks only
  }, [readingPath, diffFile]);
  useEffect(() => {
    const front = () => setFront((f) => ({ ...f, [latest.current.here]: null }));
    window.addEventListener(SHOW_BLUEPRINT, front);
    return () => window.removeEventListener(SHOW_BLUEPRINT, front);
  }, []);

  // A project closed stops its Claudes rather than leave them working unseen;
  // their conversations wait for it to be opened again.
  useEffect(
    () =>
      onClosed((root) => {
        const all = tabsNow.current;
        const gone = all.filter((x) => x.kind === "shell" && x.cwd === root && (x.live || x.session || x.start === CLAUDE.id));
        if (!gone.length) return;
        const keys = new Set(gone.map((x) => x.key));
        const sessions = gone.flatMap((x) => (x.session ? [x.session] : []));
        try {
          if (sessions.length) localStorage.setItem(PARKED_KEY + root, JSON.stringify(sessions));
        } catch {
          /* not kept: they start afresh */
        }
        for (const x of gone) {
          delete closedPlans.current[x.key];
          if (x.pty !== undefined) tabEnded(x.pty);
        }
        setTabs((t) => t.filter((x) => !keys.has(x.key) && !(x.kind === "plan" && x.of !== undefined && keys.has(x.of))));
        setActive((a) => (a[root] !== undefined && keys.has(a[root]) ? { ...a, [root]: -1 } : a));
      }),
    [],
  );
  useEffect(() => {
    if (!desktop || !here) return;
    let sessions: string[] = [];
    try {
      sessions = JSON.parse(localStorage.getItem(PARKED_KEY + here) ?? "[]");
      localStorage.removeItem(PARKED_KEY + here);
    } catch {
      return;
    }
    // From storage the server render cannot read, as the restore on launch above.
    for (const session of sessions) add(CLAUDE.id, { cwd: here, session, resume: session });
  }, [desktop, here, add]);

  /** The project's Preview switched to another of its web apps: its server stopped, the other's started. */
  const switchSite = (root: string, dir: string) => {
    try {
      localStorage.setItem(SITE_KEY + root, dir);
    } catch {
      /* this session only */
    }
    const dev = tabs.find((x) => x.dev && x.cwd === root);
    if (dev?.site === dir) return;
    if (dev) close(dev.key);
    startDev(root, dir, true);
  };

  useEffect(() => {
    // Opening an empty panel starts the default agent; a plain terminal is one menu pick or Ctrl+T away.
    const toggle = () => (open && panel.length ? show(false) : panel.length ? show(true) : add(main));
    // Asked for from the blueprint: a tab running Claude, shown; or a new one.
    const toClaude = () => {
      const last = (current?.live ? current : undefined) ?? (upFront?.live ? upFront : undefined) ?? mine.findLast((t) => t.live);
      if (!last) return add(CLAUDE.id);
      bring(last.key);
    };
    // Capture phase, so the shortcut wins before xterm's own textarea sees
    // the key and sends it to the program.
    const onKey = (e: KeyboardEvent) => {
      // Ctrl/Cmd+Shift+T: a new tab running the default agent.
      if (e.code === "KeyT" && e.shiftKey && (e.ctrlKey || e.metaKey) && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        add(main);
        return;
      }
      // Cmd+` as well as Ctrl+`, as on a Mac.
      if (e.code === "Backquote" && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
        return;
      }
      // On a Mac Cmd+T and Cmd+W, as in Terminal.app: Ctrl+T and Ctrl+W are
      // Claude Code's task list and a shell's delete-word there.
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      if (mac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === "KeyT" || e.code === "KeyW")) {
        const into = e.target as globalThis.Node;
        const tab = aside.current?.contains(into) ? current : (mainPane.current?.contains(into) || inTabSlot(into)) ? upFront : undefined;
        // Cmd+T anywhere; Cmd+W only from inside the window, leaving the blueprint's own tabs theirs.
        if (e.code === "KeyW" && !tab) return;
        e.preventDefault();
        e.stopPropagation();
        if (tab && e.code === "KeyW") close(tab.key);
        else add(null);
        return;
      }
      // The next or previous tab of the strip the key was pressed in: Ctrl+Tab
      // as in a browser, Cmd+Shift+] and [ as in a Mac's tabbed apps. Outside
      // the window and the main view's tabs, the blueprint's own tabs take it (components/chrome/tabs.tsx).
      const by =
        e.code === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey
          ? e.shiftKey ? -1 : 1
          : mac && e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && (e.code === "BracketRight" || e.code === "BracketLeft")
            ? e.code === "BracketRight" ? 1 : -1
            : 0;
      if (by) {
        const into = e.target as globalThis.Node;
        // With nothing focused, the main view, which is what is in view.
        const where = aside.current?.contains(into) ? "window" : mainPane.current?.contains(into) || inTabSlot(into) || into === document.body ? "main" : null;
        if (!where) return;
        e.preventDefault();
        e.stopPropagation();
        step(where, by);
        return;
      }
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      // Ctrl+T: a new terminal tab.
      if (e.code === "KeyT" && !e.shiftKey && !mac) {
        e.preventDefault();
        e.stopPropagation();
        add(null);
        return;
      }
      // Ctrl+W closes the tab in view, as in a browser — only from inside the
      // window, so the blueprint never loses a tab to a stray key.
      if (e.code === "KeyW" && !e.shiftKey && !mac) {
        const into = e.target as globalThis.Node;
        const tab = aside.current?.contains(into) ? current : (mainPane.current?.contains(into) || inTabSlot(into)) ? upFront : undefined;
        if (!tab) return;
        e.preventDefault();
        e.stopPropagation();
        close(tab.key);
        return;
      }
      if (e.code !== "Backquote" || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    };
    // Handed to an agent other than Claude: pasted into a tab running it,
    // or into a new one once it is up; with a question, sent as a prompt.
    const toAgent = (agent: string, t: { text: string }, question?: string) => {
      const text = question ? `${t.text}\n\n${question}` : t.text;
      const running = mine.find((x) => x.pty !== undefined && inFront(x)?.id === agent);
      if (running) {
        (question ? prompt : paste)(running.pty!, text);
        bring(running.key);
        return;
      }
      const key = add(agent);
      setToPaste((all) => ({ ...all, [key]: { text, send: !!question } }));
    };
    /** One tab along in the window's strip or the main view's (the blueprint's tabs, then the docked ones), wrapping. */
    const step = (where: "window" | "main", by: number) => {
      const blueprints = blueprintState?.tabs ?? [{ id: 0 }];
      const list: (number | { blueprint: number })[] = where === "window" ? panel.map((t) => t.key) : [...blueprints.map((m) => ({ blueprint: m.id })), ...docked.map((t) => t.key)];
      const now = where === "window" ? current?.key : (upFront?.key ?? blueprints.findIndex((m) => m.id === blueprintActive));
      const at = where === "main" && !upFront ? (now as number) : list.indexOf(now as number);
      const next = list[(at + by + list.length) % list.length];
      if (typeof next === "number") bring(next);
      else if (next) {
        setFront((f) => ({ ...f, [here]: null }));
        const p = selectTab(blueprint.name, next.blueprint);
        if (p) showTab(p);
      }
    };
    // On a Mac the menu bar takes these keys before the page sees them
    // (src-tauri/src/lib.rs). With focus in the page, the key goes back to
    // what has it, so the strip it is in steps, the blueprint's own included; with
    // focus in a Preview's page, that Preview's strip steps.
    const fromStep = desktop
      ? listen<number>("blueprint:tab-step", (e) => {
          if (document.hasFocus()) {
            const key = { code: "Tab", key: "Tab", ctrlKey: true, shiftKey: e.payload < 0, bubbles: true, cancelable: true };
            (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", key));
          } else step(open && panel.length && current?.kind === "preview" ? "window" : upFront?.kind === "preview" ? "main" : "window", e.payload);
        })
      : undefined;
    // Ctrl+Enter from the menu bar, to the terminal with focus (components/agent/shell.tsx).
    const fromSend = desktop
      ? listen("blueprint:send-now", () => {
          const key = { code: "Enter", key: "Enter", ctrlKey: true, bubbles: true, cancelable: true };
          (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", key));
        })
      : undefined;
    // Cmd+W from the menu bar, the same way.
    const fromClose = desktop
      ? listen("blueprint:tab-close", () => {
          if (document.hasFocus()) {
            const key = { code: "KeyW", key: "w", metaKey: true, bubbles: true, cancelable: true };
            (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", key));
          } else {
            const tab = open && panel.length && current?.kind === "preview" ? current : upFront?.kind === "preview" ? upFront : undefined;
            if (tab) close(tab.key);
          }
        })
      : undefined;
    window.addEventListener("keydown", onKey, true);
    window.addEventListener(TOGGLE, toggle);
    // The menu bar's Cmd+`/Ctrl+`, for when focus is in a Preview's page (src-tauri/src/lib.rs).
    const fromMenu = desktop ? listen("blueprint:toggle-workspace", toggle) : undefined;
    const off = onOpenClaude(toClaude);
    const offHand = onHand(toAgent);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener(TOGGLE, toggle);
      void fromMenu?.then((f) => f());
      void fromStep?.then((f) => f());
      void fromClose?.then((f) => f());
      void fromSend?.then((f) => f());
      off();
      offHand();
    };
  }, [open, mine, panel, docked, current, upFront, main, add, close, bring, show, desktop, blueprintState, blueprintActive, here, blueprint.name]);

  const drag = (e: React.PointerEvent) => dragWidth(e, aside, setWidth);

  const shown = open && panel.length > 0;
  // Any change of shown, not only show(): closing the last tab slides the window away too.
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    setSettled(false);
  }
  // What the window covers of the main view's right, up to its edge: what keeps
  // clear runs right up to the window, so it reads as floating over it. The plan
  // keeps clear of it, and so does the blueprint (components/blueprint/canvas.tsx), which is
  // not drawn here and reads it as --workspace-inset.
  // Kept until the window has slid away, so the blueprint widens once, after, not under it.
  // With no tab left the window is not drawn at all, so it never finishes sliding away.
  const inset = tabs.length && (shown || !settled) ? `calc(min(${width}px, 100vw - ${2 * GAP}px) + ${GAP}px)` : undefined;
  useEffect(() => {
    const root = document.documentElement.style;
    if (inset) root.setProperty("--workspace-inset", inset);
    else root.removeProperty("--workspace-inset");
    return () => void root.removeProperty("--workspace-inset");
  }, [inset]);

  /** Where the window is, or would be: dropped there, a tab goes back into it. */
  const panelLeft = () => window.innerWidth - GAP - Math.min(width, window.innerWidth - 2 * GAP);

  // A tab dragged from either strip: onto the window's side it goes there,
  // anywhere else into the main view. A press that hardly moves is a click,
  // so the button's own click only selects from the keyboard.
  const grab = (t: Tab) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-close],input")) return;
    const handle = e.currentTarget;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let to: "main" | "panel" | null = null;
    const move = (m: PointerEvent) => {
      if (to === null && Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
      if (to === null) {
        handle.setPointerCapture(e.pointerId);
        // A preview's frame would take the pointer's moves for its own page.
        document.body.dataset.dragging = "";
      }
      to = m.clientX >= panelLeft() ? "panel" : "main";
      setDragging({ key: t.key, x: m.clientX, y: m.clientY, to });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      // Hardly moved: a click, which selects the tab.
      if (to === null) return select(t.key);
      delete document.body.dataset.dragging;
      setDragging(null);
      const main = to === "main";
      if (main !== !!t.main) patch(t.key, { main });
      if (main) setFront((f) => ({ ...f, [t.cwd]: t.key }));
      else {
        setActive((a) => ({ ...a, [t.cwd]: t.key }));
        show(true);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const nameOf = (t: Tab) => {
    if (t.name) return t.name;
    // Numbered among the terminals alone, so a Preview or a plan before it never shifts it.
    // Among its own project's, for an agent in a project not in front (terminal).
    const own = tabs.filter((x) => x.cwd === t.cwd);
    const i = own.filter((x) => x.kind === "shell" && !x.dev).indexOf(t);
    const front = inFront(t);
    const previews = own.filter((x) => x.kind === "preview");
    return t.kind === "preview"
      ? previews.length > 1
        ? `Preview ${previews.indexOf(t) + 1}`
        : "Preview"
      : t.kind === "plan"
        ? (t.plan?.text.match(/^#\s+(.+)$/m)?.[1].trim() ?? "Plan")
        : t.kind === "file" || t.kind === "blank"
        ? t.title
        : t.kind === "diff"
        ? (diffFile?.path.split("/").pop() ?? "Diff")
        : t.kind !== "shell"
        ? PLATFORM[t.kind].label
        : front
          ? (agentHeading(t.heading) ?? `${front.tab} ${i + 1}`)
          : (t.label ?? `${t.title} ${i + 1}`);
  };

  // Terminals and the agents in them can be renamed; their glyph stays.
  const rename = (t: Tab) =>
    t.kind === "shell"
      ? (e: React.MouseEvent) => {
          e.preventDefault();
          nameKept.current = true;
          setNaming(t.key);
        }
      : undefined;
  const nameField = (t: Tab) => {
    const done = (value: string) => {
      setNaming(null);
      if (nameKept.current) patch(t.key, { name: value.trim() || undefined });
    };
    return (
      <input
        autoFocus
        defaultValue={nameOf(t)}
        aria-label="Tab name"
        onFocus={(e) => e.currentTarget.select()}
        onBlur={(e) => done(e.currentTarget.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            nameKept.current = false;
            e.currentTarget.blur();
          }
        }}
        size={Math.max(4, nameOf(t).length)}
        className="min-w-0 border border-border-strong bg-card px-1 text-ink outline-none"
      />
    );
  };

  /** A tab in either strip, drawn as an editor draws one. */
  // A tab in the window is drawn as an editor draws one; in the main view, as
  // the blueprint's own tabs are (components/chrome/tabs.tsx).
  const tabView = (t: Tab, selected: boolean, inMain = false) =>
    inMain ? (
      <div
        key={t.key}
        role="tab"
        aria-selected={selected}
        onPointerDown={grab(t)}
        title="Drag onto the window to put it back"
        className={cn(tabLook(selected, true), "cursor-default", dragging?.key === t.key && "opacity-40")}
      >
        {naming === t.key ? (
          <span className="flex min-w-0 items-center gap-1.5">
            {iconOf(t)}
            {nameField(t)}
          </span>
        ) : (
          <button type="button" onClick={(c) => c.detail === 0 && select(t.key)} onContextMenu={rename(t)} className="flex min-w-0 cursor-pointer items-center gap-1.5">
            {iconOf(t)}
            <TabLabel>{nameOf(t)}</TabLabel>
            {t.status ? <StatusDot status={t.status} /> : driven[t.key] && !selected ? <StatusDot status="working" /> : null}
          </button>
        )}
        <TabClose label={nameOf(t)} active={selected} onClose={() => close(t.key)} />
      </div>
    ) : (
    <div
      key={t.key}
      role="tab"
      aria-selected={selected}
      onPointerDown={grab(t)}
      title="Drag onto the blueprint to open it in the main view, or back onto the window"
      className={cn(
        "group flex w-40 min-w-[76px] shrink cursor-default items-center gap-2 border-r border-border-gray pl-3 pr-2 text-[12px]",
        selected ? "bg-surface-container-low text-ink" : "border-b text-muted-slate hover:text-ink",
        dragging?.key === t.key && "opacity-40",
      )}
    >
      {naming === t.key ? (
        <span className="flex min-w-0 items-center gap-1.5">
          {iconOf(t)}
          {nameField(t)}
        </span>
      ) : (
        <button type="button" onClick={(c) => c.detail === 0 && select(t.key)} onContextMenu={rename(t)} title={nameOf(t)} className="flex min-w-0 cursor-pointer items-center gap-1.5">
          {iconOf(t)}
          <span className="truncate">{nameOf(t)}</span>
          {t.status ? <StatusDot status={t.status} /> : driven[t.key] && !selected ? <StatusDot status="working" /> : null}
        </button>
      )}
      <button
        type="button"
        data-close
        onClick={() => close(t.key)}
        aria-label={`Close ${nameOf(t)}`}
        className="ml-auto flex size-[18px] shrink-0 cursor-pointer items-center justify-center text-faint opacity-0 hover:bg-surface-container hover:text-ink group-hover:opacity-100 group-aria-selected:opacity-100"
      >
        ×
      </button>
    </div>
  );
  const project = projects[here];
  const phones = (["ios", "android"] as const).filter((p) => project?.[p]);
  const offer =
    phones.length && !offers[here] && !offered(here) && !mine.some((t) => t.kind === "ios" || t.kind === "android") ? (
      <Offer
        phones={phones}
        onPick={(p) => {
          phone(p);
          setOffers((all) => ({ ...all, [here]: true }));
        }}
        onDismiss={() => {
          try {
            localStorage.setItem(OFFER_KEY + here, "1");
          } catch {
            /* asked again next time */
          }
          setOffers((all) => ({ ...all, [here]: true }));
        }}
      />
    ) : null;
  if (!tabs.length) return offer;
  const stagedAt = tabs.find((t) => t.key === staged);
  return (
    <>
    {offer}
    <motion.aside
      ref={aside}
      aria-label="Workspace"
      aria-hidden={!shown}
      initial={{ x: "110%" }}
      animate={{ x: shown ? 0 : "110%" }}
      transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
      onAnimationComplete={() => setSettled(true)}
      style={{
        top: (desktop ? TITLEBAR : 0) + GAP,
        bottom: STATUSBAR + GAP,
        right: GAP,
        // Never wider than the window allows, whatever was dragged out before.
        width: `min(${width}px, calc(100vw - ${2 * GAP}px))`,
        visibility: !shown && settled ? "hidden" : "visible",
      }}
      data-chrome
      className={cn(
        "fixed flex flex-col rounded-lg bg-surface-container-low shadow-float z-40",
        // A staged Preview lies past the window's edge, and would be clipped.
        !stagedAt?.main && stagedAt ? "overflow-visible" : "overflow-hidden",
      )}
    >
      <div
        onPointerDown={drag}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspace"
        className="absolute inset-y-6 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/20"
      />
      {/* Tabs as an editor draws them: the open one is the colour of the
          pane below it and has no line under it, so it reads as the front of
          the terminal rather than a pill above it. */}
      <header data-chrome="bar" className="flex h-7 shrink-0 items-stretch bg-surface-container" role="tablist">
        <div className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
          {panel.map((t) => tabView(t, t.key === current?.key))}
        </div>
        <button
          type="button"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.left, y: r.bottom + 4 });
          }}
          aria-label="New tab"
          aria-haspopup="menu"
          title={`New tab (${keys(onMac, "T")} for a terminal, ${keys(onMac, "T", { shift: true })} for the default agent)`}
          className="flex w-7 shrink-0 cursor-pointer items-center justify-center border-b border-border-gray text-[15px] text-muted-slate hover:bg-surface-container-low hover:text-ink"
        >
          +
        </button>
        <div className="flex-1 border-b border-border-gray" />
        <button
          type="button"
          onClick={() => show(false)}
          aria-label="Hide workspace"
          title={`Hide (${keys(onMac, "`")}) — everything keeps running. ${keys(onMac, "W")} closes a tab.`}
          className="flex w-7 shrink-0 cursor-pointer items-center justify-center border-b border-border-gray text-[12px] text-muted-slate hover:bg-surface-container-low hover:text-ink"
        >
          ✕
        </button>
      </header>
      {menu ? (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            // A terminal first, then the default agent and the rest in their usual order.
            { label: "Terminal", icon: <TerminalIcon />, onClick: () => add(null) },
            ...[...agents]
              .sort((a, b) => Number(b.id === main) - Number(a.id === main))
              .map((a) => ({ label: a.label, icon: <AgentIcon id={a.id} />, onClick: () => add(a.id) })),
            ...phones.map((p) => ({ label: PLATFORM[p].label === "iOS" ? "iOS Simulator" : "Android emulator", icon: <PhoneIcon />, onClick: () => phone(p) })),
          ]}
        />
      ) : null}
      <div ref={setPanelSlot} className="relative min-h-0 flex-1 pt-1.5" />
      {/* Under the terminal, beside where a prompt is typed: Claude Code draws
          its input at the foot of the tab, so what the next prompt will carry
          sits next to it rather than across the top of the window. */}
      {current?.pty !== undefined ? (
        <Strip
          tab={current}
          pty={current.pty}
          agents={current.found === false ? others : agents}
          onRun={(id) => patch(current.key, { ran: id })}
        />
      ) : null}
    </motion.aside>
    <section
      ref={mainPane}
      aria-label="Main view"
      // Invisible, not display: none, with nothing docked: another project's
      // Preview kept in here would be laid out at 0×0 and back on every
      // project switch, a whole page's layout on the app's own thread.
      aria-hidden={!docked.length}
      style={{ top: desktop ? TITLEBAR : 0, bottom: STATUSBAR, left: rail }}
      className={cn("pointer-events-none fixed right-0 z-30 flex flex-col", !docked.length && "invisible")}
    >
      {/* The blueprint's own tabs, as its strip draws them (components/chrome/tabs.tsx),
          then the tabs dragged here, drawn the same way: with a tab here the
          strip reads as it does without one, just longer. */}
      <InTabSlot>
      <header role="tablist" data-chrome="bar" data-section-tabs="main" className={cn(TAB_STRIP, "pointer-events-auto relative min-w-0 shrink", !docked.length && "hidden")}>
        {blueprintTabs.map((m) => {
          const label = titleOf(m.path, m.file);
          const selected = !upFront && m.id === blueprintActive;
          const closable = blueprintTabs.length > 1;
          const toBlueprint = () => {
            setFront((f) => ({ ...f, [here]: null }));
            const p = selectTab(blueprint.name, m.id);
            if (p) showTab(p);
          };
          const closeBlueprint = () => {
            const p = closeTab(blueprint.name, m.id);
            if (p) showTab(p);
          };
          return (
            <div
              key={`blueprint-${m.id}`}
              role="tab"
              data-tab-id={m.id}
              aria-selected={selected}
              tabIndex={0}
              title={label}
              onClick={selected ? undefined : toBlueprint}
              onKeyDown={(e) => {
                if (!selected && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  toBlueprint();
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && closable) {
                  e.preventDefault();
                  closeBlueprint();
                }
              }}
              className={cn(tabLook(selected, closable), !selected && "cursor-pointer", drop !== null && "on" in drop && drop.on === m.id && DROP_TARGET, justOpened(m.id) && TAB_OPENED)}
            >
              {!m.path.length && !m.file ? <BlueprintIcon /> : null}
              <TabLabel>{label}</TabLabel>
              {closable ? <TabClose label={label} active={selected} onClose={closeBlueprint} /> : null}
            </div>
          );
        })}
        {docked.map((t) => tabView(t, t.key === upFront?.key, true))}
        <NewTab
          hidePreview={mine.some((x) => x.kind === "preview")}
          onBlueprint={() => {
            setFront((f) => ({ ...f, [here]: null }));
            openInTab(blueprint.name, []);
          }}
        />
        <DropMarker drop={drop} />
      </header>
      </InTabSlot>
      <div
        ref={setMainSlot}
        className={cn("relative min-h-0 flex-1 bg-paper", upFront ? "pointer-events-auto" : "invisible")}
      />
      {upFront?.pty !== undefined ? (
        <div data-chrome className="pointer-events-auto bg-surface-container-low">
          <Strip
            tab={upFront}
            pty={upFront.pty}
            agents={upFront.found === false ? others : agents}
            onRun={(id) => patch(upFront.key, { ran: id })}
          />
        </div>
      ) : null}
    </section>
    {dragging ? (
      <>
        {/* Where the tab will go, shown before it is let go. */}
        <div
          aria-hidden
          style={
            dragging.to === "panel"
              ? { top: (desktop ? TITLEBAR : 0) + GAP, bottom: STATUSBAR + GAP, right: GAP, left: panelLeft() }
              : { top: desktop ? TITLEBAR : 0, bottom: STATUSBAR, left: rail, right: shown ? window.innerWidth - panelLeft() + GAP : 0 }
          }
          className="pointer-events-none fixed z-50 border-2 border-dashed border-accent/60 bg-accent/8"
        />
        <div
          aria-hidden
          style={{ left: dragging.x + 12, top: dragging.y + 10 }}
          className="pointer-events-none fixed z-50 flex items-center gap-1.5 border border-border-gray bg-card px-2.5 py-1 text-[12px] text-ink shadow-lift"
        >
          {(() => {
            const t = tabs.find((x) => x.key === dragging.key);
            return t ? (
              <>
                {iconOf(t)}
                {nameOf(t)}
                <span className="text-faint">→ {dragging.to === "panel" ? "window" : "main view"}</span>
              </>
            ) : null;
          })()}
        </div>
      </>
    ) : null}
    {/* With the window closed, its agents float in the corner, so one still
        working, or done and waiting to be read, is not lost from sight. */}
    {!shown && panel.some((t) => t.status) ? (
      <motion.div
        drag
        dragMomentum={false}
        dragConstraints={{ top: 0, left: -window.innerWidth, right: 0, bottom: window.innerHeight }}
        onDragStart={() => (dotsMoved.current = true)}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        style={{ x: dotsX, y: dotsY, right: GAP, top: (desktop ? TITLEBAR : 0) + GAP }}
        title="Drag to move"
        data-chrome
        className="fixed z-40 flex cursor-grab flex-col items-center gap-0.5 rounded-lg border border-border-gray bg-card p-0.5 shadow-lift active:cursor-grabbing"
      >
        {panel
          .filter((t) => t.status)
          .map((t) => (
            <button
              key={t.key}
              type="button"
              // A drag ends on a button too: only a press that stayed put opens it.
              onPointerDown={() => (dotsMoved.current = false)}
              onClick={() => !dotsMoved.current && bring(t.key)}
              title={`${nameOf(t)}: ${DOT[t.status!].label}`}
              className="flex size-5 cursor-pointer items-center justify-center hover:bg-surface-container"
            >
              <StatusDot status={t.status!} />
            </button>
          ))}
      </motion.div>
    ) : null}
    {tabs.map((t) => {
          const inView = (x: Tab) => (x.main ? x.cwd === here && x.key === upFront?.key : shown && x.key === current?.key);
          // A dev server is drawn under the toolbar of its project's Preview in
          // view, so any of them can switch to it; else under the first.
          const serverIn = (cwd: string) => {
            const pages = tabs.filter((x) => x.kind === "preview" && x.cwd === cwd);
            const seen = pages.filter(inView);
            return seen.find((x) => serverShown[x.key]) ?? seen[0] ?? pages[0];
          };
          const host = t.dev ? serverIn(t.cwd) : t;
          const visible = !!host && inView(host) && (!t.dev || !!serverShown[host.key]);
          const slot = host?.main ? mainSlot : panelSlot;
          if (t.kind === "preview") {
            const dev = tabs.find((x) => x.dev && x.cwd === t.cwd);
            const sites = projects[t.cwd]?.web ?? [];
            // Only the Preview the dev server's terminal is drawn in can switch
            // to it; with none running, switching starts it.
            const owns = (!!dev || sites.length > 0) && serverIn(t.cwd) === t;
            return (
              <Held key={t.key} slot={slot}>
              <Preview
                id={t.key}
                root={t.cwd}
                target={servers[t.cwd]}
                visible={visible}
                waiting={servers[t.cwd] ? undefined : dev?.run}
                asking={dev ? asking[t.cwd] : undefined}
                onAnswer={(yes) => {
                  if (dev?.pty !== undefined) void invoke("pty_write", { id: dev.pty, data: yes ? "y\r" : "n\r" });
                  setAsking((all) => ({ ...all, [t.cwd]: undefined }));
                }}
                serverShown={owns && serverShown[t.key]}
                onServer={
                  owns
                    ? (on) => {
                        if (on && !dev) startDev(t.cwd, undefined, true);
                        setServerShown((s) => ({ ...s, [t.key]: on }));
                      }
                    : undefined
                }
                sites={owns && sites.length > 1 ? sites.map((x) => x.dir) : undefined}
                site={dev?.site}
                onSite={(dir) => switchSite(t.cwd, dir)}
                onStart={owns && !dev ? () => startDev(t.cwd, undefined, true) : undefined}
                docked={!!t.main}
                staged={staged === t.key}
              />
              </Held>
            );
          }
          if (t.kind === "plan") {
            const claude = tabs.find((x) => x.key === t.of);
            return !t.plan ? null : (
              <Held key={t.key} slot={slot}>
              <PlanView
                plan={t.plan}
                visible={visible}
                status={claude?.status}
                pty={claude?.pty}
                read={() => (t.of === undefined ? [] : (screens.current[t.of]?.() ?? []))}
                onAnswered={(next) => {
                  const at = next.state === "approved" ? { approvedAt: Date.now() } : {};
                  setTabs((all) => all.map((x) => (x.key === t.key && x.plan ? { ...x, plan: { ...x.plan, ...next, ...at } } : x)));
                }}
                onShowClaude={claude ? () => bring(claude.key) : undefined}
                // The window floats over the main view's right; the plan keeps clear of it.
                inset={t.main ? inset : undefined}
              />
              </Held>
            );
          }
          if (t.kind === "file")
            return !t.file ? null : (
              <Held key={t.key} slot={slot}>
                <FileTab path={t.file} host={t.host} line={t.line} visible={visible} inset={t.main ? inset : undefined} />
              </Held>
            );
          if (t.kind === "diff")
            return (
              <Held key={t.key} slot={slot}>
                <DiffTab visible={visible} inset={t.main ? inset : undefined} />
              </Held>
            );
          if (t.kind === "blank")
            return (
              <Held key={t.key} slot={slot}>
                <Preview id={t.key} root={t.cwd} visible={visible} docked={!!t.main} blank />
              </Held>
            );
          if (t.kind !== "shell")
            return (
              <Held key={t.key} slot={slot}>
              <Device
                platform={t.kind}
                root={t.cwd}
                visible={visible}
                onCommand={(command, label, behind) => add(null, { run: command, label, cwd: t.cwd }, behind)}
                onShowTab={(key) => {
                  setActive((a) => ({ ...a, [t.cwd]: key }));
                  if (t.cwd === here) show(true);
                }}
                tabOpen={(key) => tabs.some((x) => x.key === key)}
              />
              </Held>
            );
          const shell = (
          <Shell
            startClaude={t.start === CLAUDE.id}
            claude={!!t.live}
            resume={t.resume}
            run={t.run ?? (t.start && t.start !== CLAUDE.id ? agentById(t.start)?.command : undefined)}
            cwd={t.cwd || undefined}
            host={t.host}
            visible={visible}
            onOutput={(text) => {
              if (t.dev) heard(t, text);
              watchCredit(t, text);
              printing(t.key, text);
            }}
            onInput={() => {
              typed.current[t.key] = Date.now();
              rang.current[t.key] = false;
              // The user restarting the dev server: the address it prints next is followed.
              if (t.dev) tails.current[t.key] = "";
            }}
            onTitle={(title) => patch(t.key, { title })}
            onHeading={(heading) => patch(t.key, { heading })}
            onScreen={(read) => (screens.current[t.key] = read)}
            onClaude={(found) => patch(t.key, { found })}
            onCredit={(credit) => patch(t.key, { credit, outOfCredit: false })}
            onOpenPlan={() => reopenPlan(t.key, t.cwd)}
            session={t.session}
            onOpenFile={(file, line) => openFile(t.cwd, file, line, t.host)}
            onSpawn={(pty) => {
              patch(t.key, { pty });
              tabStarted(pty, t.start === CLAUDE.id);
            }}
            onExit={() => !borrowed.current.has(t.key) && close(t.key)}
          />
          );
          return (
          <Held key={t.key} slot={slot}>
            {t.dev ? (
              // Clear of the window in the main view, as its Preview is (components/preview/preview.tsx).
              <div className={cn("absolute inset-x-0 top-9 bottom-0", !visible && "hidden")} style={host?.main ? { right: "var(--workspace-inset, 0px)" } : undefined}>
                {shell}
              </div>
            ) : (
              shell
            )}
            {!t.credit && t.session && t.offerCredit && visible ? (
              <div data-chrome className="absolute inset-x-3 bottom-3 z-10 flex animate-[dialog-in_.18s_ease-out] items-center gap-4 rounded-lg border border-border-gray bg-card px-4 py-3 text-[13.5px] font-medium text-ink shadow-lift">
                <span className="min-w-0 flex-1">You chose Blueprint credit.</span>
                <button type="button" onClick={() => toOwnClaude(tabsNow.current.filter((x) => x.offerCredit).map((x) => x.key), true)} className="h-8 shrink-0 cursor-pointer rounded bg-accent px-3.5 text-[13px] font-medium text-on-accent transition-[background-color,transform] duration-150 hover:bg-accent-strong active:scale-[0.97]">
                  Switch to Blueprint credit
                </button>
              </div>
            ) : null}
            {t.credit && t.session && (t.outOfCredit || t.offerOwn) && visible ? (
              <div data-chrome className="absolute inset-x-3 bottom-3 z-10 flex animate-[dialog-in_.18s_ease-out] items-center gap-4 rounded-lg border border-border-gray bg-card px-4 py-3 text-[13.5px] font-medium text-ink shadow-lift">
                <span className="min-w-0 flex-1">{t.outOfCredit ? "Your Blueprint credit is used up." : "You chose your own Claude Code."}</span>
                <button type="button" onClick={() => toOwnClaude(tabsNow.current.filter((x) => x.credit).map((x) => x.key))} className="h-8 shrink-0 cursor-pointer rounded bg-accent px-3.5 text-[13px] font-medium text-on-accent transition-[background-color,transform] duration-150 hover:bg-accent-strong active:scale-[0.97]">
                  Switch to my Claude Code
                </button>
              </div>
            ) : null}
          </Held>
          );
        })}
    </>
  );
}
