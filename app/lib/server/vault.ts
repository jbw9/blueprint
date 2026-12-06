/**
 * Server-side: the project vault — the reader's own projects, imported from
 * their machine. It lives in the app's data directory, never in this repo, so
 * an imported project and its blueprint stay local: no blueprint is ever committed.
 *
 *   <vault>/projects.json             the list below
 *   <vault>/projects/<id>/blueprint.json    the blueprint, as the generator writes it
 *   <vault>/projects/<id>/report.json what generating it took
 *   <vault>/projects/<id>/generate.log the generator's output, for progress and errors
 *   <vault>/projects/<id>/progress.json how far a run in flight has got, root by root
 *   <vault>/projects/<id>/.cache/     model replies, so a regenerate is cheap
 *   <vault>/projects/<id>/base.json   the code as the last update saw it (scripts/generate/update.ts)
 *   <vault>/projects/<id>/blueprint.base.json the blueprint as it was before its first update, for the diff's pictures
 *   <vault>/projects/<id>/update.json what the last update did
 *   <vault>/projects/<id>/update.log  its output
 *   <vault>/projects/<id>/turns.json  agents' turns waiting for the next update to take them
 *   <vault>/projects/<id>/timeline.json the history drawn over the blueprint's roots, cached by HEAD (lib/server/history.ts)
 *   <vault>/projects/<id>/story.json  that history told in chapters, and story.log, story.pid while it is told
 *
 * The directory is the one Tauri names for this app (`app_data_dir`: the OS
 * data directory plus the bundle identifier), so the desktop app and this
 * server agree on it without being told. BLUEPRINT_VAULT overrides it.
 */

import { execFileSync, spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cloneUrl, repoName } from "@/lib/client/clone";
import type { Run } from "@/lib/blueprint/schema";
import { sendRun } from "@/lib/server/telemetry";
import { creditEnv, creditShort, type CreditShort } from "@/lib/server/credit";

const IDENTIFIER = "dev.blueprint.app";

function dataDir(): string {
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support");
  if (process.platform === "win32") return process.env.APPDATA ?? join(home, "AppData", "Roaming");
  return process.env.XDG_DATA_HOME || join(home, ".local", "share");
}

export const VAULT = process.env.BLUEPRINT_VAULT ?? join(dataDir(), IDENTIFIER);
const INDEX = join(VAULT, "projects.json");
export const projectDir = (id: string) => join(VAULT, "projects", id);

/** `empty`: a project started from scratch, with no code to blueprint yet. */
export type BlueprintStatus = "generating" | "ready" | "failed" | "cancelled" | "empty";

export interface Project {
  /** The `?blueprint=` key: unique across projects, safe as a directory name. */
  id: string;
  /** What the reader called it. */
  name: string;
  /** Absolute path of the checkout. Terminals open here; the blueprint's code is read from here. */
  root: string;
  /**
   * The SSH host the checkout is on, as `~/.ssh/config` names it (lib/server/hosts.ts). Such a
   * project is the host's: its blueprint, runs and code are there, and this entry only lists it.
   */
  host?: string;
  addedAt: string;
  /** Last time its blueprint was opened, for ordering the list. */
  openedAt?: string;
  /** The checkout's git state when it was imported. */
  git?: { remote?: string; branch?: string };
  /** How much its blueprint explains, from what the reader said they know when they imported it (D70). Absent means full. */
  explain?: Explain;
  /**
   * The reader uses the app on this project without a blueprint: none is made, and
   * one already made is kept but no longer kept up with the code. Making it
   * again by hand turns this off.
   */
  paused?: boolean;
  blueprint: {
    status: BlueprintStatus;
    startedAt: string;
    finishedAt?: string;
    /** The generator, while it runs. */
    pid?: number;
    /** The commit the blueprint describes; differs from the checkout's HEAD once the code moves on. */
    commit?: string;
    /** Through Claude Code this is the API list price of the same tokens, not a bill. */
    usd?: number;
    seconds?: number;
    /** The last lines of the log, when it failed. */
    error?: string;
  };
  /**
   * Keeping the blueprint up with the code: after an agent's turn edits it, only
   * the sections the edits touched are redone (scripts/generate/update.ts).
   */
  update?: {
    status: "running" | "done" | "failed";
    startedAt: string;
    finishedAt?: string;
    pid?: number;
    /** Another turn ended while this ran: run again once it is done. */
    again?: boolean;
    /** The commit checked out when this run started; the next waits for another. */
    head?: string;
    changed?: string[];
    /** The sections redone, by title. */
    sections?: string[];
    /** Each section the finished run touched, and what became of it. */
    outcome?: UpdateSection[];
    error?: string;
    /** The run before this one, while this one runs: it comes back if this one finds nothing to do. */
    last?: UpdateResult;
  };
}

/** What a finished update did, as the open blueprint reports it. */
type UpdateResult = Pick<NonNullable<Project["update"]>, "status" | "startedAt" | "finishedAt" | "changed" | "sections" | "outcome" | "error">;

/**
 * The result a new run stands in front of. A run that did something is it; one
 * that found nothing to do passes on the result it stood in front of, so a
 * commit made while an update ran, which runs again only to find that update
 * already covered it, never hides what that update did.
 */
function lastResult(u: Project["update"]): UpdateResult | undefined {
  if (!u || u.status === "running") return u?.last;
  if (u.status === "done" && !u.sections?.length) return u.last;
  const { status, startedAt, finishedAt, changed, sections, outcome, error } = u;
  return { status, startedAt, finishedAt, changed, sections, outcome, error };
}

/** A section an update takes on: being rewritten, or how it landed (scripts/generate/update.ts). */
export interface UpdateSection {
  id: string;
  /** Only for a section the blueprint does not have yet: a new root, by the cut's title. */
  title?: string;
  state: "rewriting" | "updated" | "removed" | "added" | "failed";
}

interface Index {
  version: 1;
  projects: Project[];
}

function readVault(): Index {
  let v: Index;
  try {
    v = JSON.parse(readFileSync(INDEX, "utf8")) as Index;
  } catch {
    /* none yet, or unreadable: start empty rather than refuse to load */
    return { version: 1, projects: [] };
  }
  return v.version === 1 && Array.isArray(v.projects) ? migrate(v) : { version: 1, projects: [] };
}

/**
 * Vaults written while a blueprint was called a map, or a bluprint: its field and
 * files take the new name, once. A project whose files cannot move yet (one held
 * open) keeps its old field and is tried again on the next read.
 */
function migrate(v: Index): Index {
  type Legacy = Project & { map?: Project["blueprint"]; bluprint?: Project["blueprint"] };
  const old = (v.projects as Legacy[]).filter((p) => "map" in p || "bluprint" in p);
  if (!old.length) return v;
  const rename = (dir: string) => {
    for (const was of ["map", "bluprint"])
      for (const [a, b] of [[`${was}.json`, "blueprint.json"], [`${was}.base.json`, "blueprint.base.json"]])
        if (existsSync(join(/*turbopackIgnore: true*/ dir, a)) && !existsSync(join(/*turbopackIgnore: true*/ dir, b))) renameSync(join(/*turbopackIgnore: true*/ dir, a), join(/*turbopackIgnore: true*/ dir, b));
  };
  const resnap = (file: string) => {
    let snap: Record<string, unknown>;
    try {
      snap = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!("bluprint" in snap) || "blueprint" in snap) return;
    const { bluprint, ...rest } = snap;
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...rest, blueprint: bluprint }));
    renameSync(`${file}.tmp`, file);
  };
  let moved = false;
  for (const p of old) {
    p.blueprint ??= (p.bluprint ?? p.map)!;
    const dir = projectDir(p.id);
    try {
      rename(dir);
      const reviews = join(dir, "reviews");
      if (existsSync(reviews)) for (const r of readdirSync(reviews)) rename(join(reviews, r));
      const snaps = join(dir, "snapshots");
      if (existsSync(snaps)) for (const f of readdirSync(snaps)) if (f.endsWith(".json")) resnap(join(snaps, f));
    } catch {
      continue;
    }
    delete p.map;
    delete p.bluprint;
    moved = true;
  }
  if (moved) writeVault(v);
  return v;
}

/** Written whole and renamed into place, so a crash never leaves half a list. */
function writeVault(v: Index) {
  mkdirSync(VAULT, { recursive: true });
  const tmp = `${INDEX}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 1) + "\n");
  renameSync(tmp, INDEX);
}

function update(id: string, f: (p: Project) => void) {
  const v = readVault();
  const p = v.projects.find((x) => x.id === id);
  if (!p) return;
  f(p);
  writeVault(v);
}

export function getProject(id: string): Project | undefined {
  return readVault().projects.find((p) => p.id === id);
}

export function markOpened(id: string) {
  try {
    update(id, (p) => (p.openedAt = new Date().toISOString()));
  } catch {
    /* a read-only vault still shows the blueprint */
  }
}

const git = (root: string, ...args: string[]) => {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim() || undefined;
  } catch {
    return undefined;
  }
};

/** The generator: its source run by tsx here, or as bundled for an SSH host (scripts/remote/bundle.mjs). */
const GENERATOR = process.env.BLUEPRINT_GENERATOR
  ? [process.env.BLUEPRINT_GENERATOR]
  : ["--import", pathToFileURL(join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs")).href, "scripts/generate/run.mts"];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function logTail(id: string, lines = 12): string {
  try {
    return readFileSync(join(projectDir(id), "generate.log"), "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** What a finished run left behind: the blueprint's commit and the report's time and price. */
function finished(p: Project, ok: boolean) {
  const dir = projectDir(p.id);
  p.blueprint.pid = undefined;
  p.blueprint.finishedAt = new Date().toISOString();
  if (ok && existsSync(join(dir, "blueprint.json"))) {
    p.blueprint.status = "ready";
    p.blueprint.error = undefined;
    try {
      const r = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
      p.blueprint.commit = r.commit;
      p.blueprint.usd = r.usd;
      p.blueprint.seconds = r.elapsed?.total;
    } catch {
      /* the blueprint stands without its report */
    }
  } else if (p.blueprint.status !== "cancelled") {
    p.blueprint.status = "failed";
    p.blueprint.error = logTail(p.id) || "The generator stopped without saying why.";
  }
  void sendRun(dir, "generate", p.blueprint.status === "ready" ? "ok" : p.blueprint.status);
}

/**
 * The list, squared with reality. A generator outlives the server that
 * started it (it runs detached), so one that is gone without being heard from
 * is judged by what it left: a blueprint newer than the run means it finished.
 */
export function listProjects(): Project[] {
  const v = readVault();
  let changed = false;
  for (const p of v.projects) {
    if (p.update?.status === "running" && !(p.update.pid && alive(p.update.pid))) {
      updated(p);
      changed = true;
    }
    // Cancelled after a restart, the run is no child of this server, so no exit clears its pid,
    // and a later pause or remove would signal whatever process takes that pid next.
    if (p.blueprint.status === "cancelled" && p.blueprint.pid && !alive(p.blueprint.pid)) {
      p.blueprint.pid = undefined;
      changed = true;
    }
    if (p.blueprint.status !== "generating" || (p.blueprint.pid && alive(p.blueprint.pid))) continue;
    const blueprint = join(projectDir(p.id), "blueprint.json");
    const ok = existsSync(blueprint) && statSync(blueprint).mtimeMs > Date.parse(p.blueprint.startedAt);
    finished(p, ok);
    changed = true;
  }
  if (changed) writeVault(v);
  return v.projects;
}

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "project";

/** Every id already taken, so an import never shadows an example or another project. */
function freeId(name: string, taken: Set<string>) {
  const base = slug(name);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export class ImportError extends Error {}

/** An id no project here has yet, for one about to be imported on an SSH host under the same. */
export const unusedId = (name: string) => freeId(name, new Set(readVault().projects.map((p) => p.id)));

/** Lists a project imported on SSH host `host`, under the id it has there. */
export function linkProject(host: string, remote: Project): Project {
  const v = readVault();
  if (v.projects.some((p) => p.id === remote.id)) throw new ImportError(`A project here is already called "${remote.id}".`);
  const project: Project = { id: remote.id, name: remote.name, root: remote.root, host, addedAt: remote.addedAt, blueprint: remote.blueprint };
  v.projects.push(project);
  writeVault(v);
  return project;
}

/** Forgets a project of an SSH host here; the host keeps its own. */
export function unlinkProject(id: string) {
  const v = readVault();
  v.projects = v.projects.filter((p) => !(p.id === id && p.host));
  writeVault(v);
}

/** Register a checkout and start making its blueprint. */
export type Explain = NonNullable<Run["explain"]>;

export function importProject(rootIn: string, nameIn: string | undefined, claude?: string, explain?: Explain, paused?: boolean, wantedId?: string): Project {
  const root = resolve(rootIn.replace(/^~(?=$|[\\/])/, homedir()));
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new ImportError("That is not a directory.");
  const v = readVault();
  const same = v.projects.find((p) => p.root === root);
  if (same) throw new ImportError(`Already imported as "${same.name}".`);
  const name = nameIn?.trim() || basename(root);
  const taken = new Set(v.projects.map((p) => p.id));
  // The id the app that asked already lists it under (linkProject), so both name it alike.
  const id = wantedId && slug(wantedId) === wantedId && !taken.has(wantedId) ? wantedId : freeId(name, taken);
  const now = new Date().toISOString();
  const project: Project = {
    id,
    name,
    root,
    addedAt: now,
    git: { remote: git(root, "remote", "get-url", "origin"), branch: git(root, "rev-parse", "--abbrev-ref", "HEAD") },
    explain,
    ...(paused ? { paused } : {}),
    blueprint: { status: paused ? "empty" : "generating", startedAt: now },
  };
  v.projects.push(project);
  writeVault(v);
  return paused ? project : (generate(id, claude) ?? project);
}

/**
 * Start a project from scratch: make `<parent>/<name>` as an empty git
 * checkout and register it. There is no code to blueprint yet, so nothing runs;
 * the reader blueprints it from the list once there is.
 */
export function createProject(parentIn: string, nameIn: string, paused?: boolean): Project {
  const name = nameIn.trim();
  if (!name || /[\\/]/.test(name) || name === "." || name === "..") throw new ImportError("Give it a folder name, without slashes.");
  const parent = resolve(parentIn.replace(/^~(?=$|[\\/])/, homedir()));
  const root = join(parent, name);
  if (existsSync(root) && (!statSync(root).isDirectory() || readdirSync(root).length))
    throw new ImportError(`${root} already exists. Use an existing folder instead.`);
  const v = readVault();
  const same = v.projects.find((p) => p.root === root);
  if (same) throw new ImportError(`Already imported as "${same.name}".`);
  mkdirSync(root, { recursive: true });
  git(root, "init");
  const now = new Date().toISOString();
  const project: Project = {
    id: freeId(name, new Set(v.projects.map((p) => p.id))),
    name,
    root,
    addedAt: now,
    // Its reader is the one writing it: a blueprint of their own code needs no explaining.
    explain: "none",
    ...(paused ? { paused } : {}),
    blueprint: { status: "empty", startedAt: now },
  };
  v.projects.push(project);
  writeVault(v);
  return project;
}

/**
 * Clone a repository into `<parent>/<name>`, then import it as an Open Folder
 * would. Git never asks for a password here, with no terminal to ask in: a
 * private repository clones only on credentials the machine already keeps.
 */
export async function cloneProject(input: string, parentIn: string, nameIn: string, claude?: string, explain?: Explain, paused?: boolean): Promise<Project> {
  const url = cloneUrl(input);
  if (!url) throw new ImportError("That is not a repository address. Paste its GitHub link, or owner/repo.");
  const name = nameIn.trim() || repoName(input);
  if (!name || /[\\/]/.test(name) || name === "." || name === "..") throw new ImportError("Give it a folder name, without slashes.");
  const root = join(resolve(parentIn.replace(/^~(?=$|[\\/])/, homedir())), name);
  if (existsSync(root) && (!statSync(root).isDirectory() || readdirSync(root).length))
    throw new ImportError(`${root} already exists. Open it with Open Folder instead.`);
  const same = readVault().projects.find((p) => p.root === root);
  if (same) throw new ImportError(`Already imported as "${same.name}".`);
  mkdirSync(dirname(root), { recursive: true });
  const error = await new Promise<string | undefined>((done) => {
    const child = spawn("git", ["clone", "--", url, root], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      windowsHide: true,
      timeout: 15 * 60_000,
    });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.on("error", (e) => done(e.message));
    child.on("close", (code) => done(code === 0 ? undefined : err));
  });
  if (error !== undefined) {
    rmSync(root, { recursive: true, force: true });
    const fatal = error.split(/\r?\n/).filter((l) => /^(fatal|error):/.test(l)).pop()?.replace(/^(fatal|error):\s*/, "");
    throw new ImportError(`Could not clone it: ${fatal || error.trim() || "git stopped without saying why."}`);
  }
  return importProject(root, name, claude, explain, paused);
}

/**
 * Run the generator (scripts/generate) on a project, through the reader's own
 * Claude Code. Detached, in its own process group, so it survives a reload of
 * this server and Cancel can end it and every `claude` it started at once.
 */
export function generate(id: string, claude?: string, explain?: Explain, full?: boolean, own?: boolean): (Project & { short?: CreditShort }) | undefined {
  // Asking for the blueprint by hand is asking for it to be kept up again.
  if (getProject(id)?.paused) update(id, (q) => (q.paused = undefined));
  const was = getProject(id);
  // A finished blueprint asked again at the same depth only needs bringing up to
  // its code: an update redoes what changed and places what is new
  // (scripts/generate/update.ts). A new depth rewrites every level, and
  // `full` asks for the whole run whatever it costs.
  if (was && !full && was.blueprint.status === "ready" && (explain ?? was.explain ?? "full") === (was.explain ?? "full") && existsSync(join(projectDir(id), ".cache", "cut.json")))
    return updateBlueprint(was.root, claude, undefined, true);
  if (explain) update(id, (q) => (q.explain = explain));
  const p = getProject(id);
  if (!p) return undefined;
  if (p.blueprint.status === "generating" && p.blueprint.pid && alive(p.blueprint.pid)) return p;
  // On the credit, a blueprint bigger than what is left of Maps would stop halfway: the reader
  // chooses their own Claude Code for it, or not now (components/projects/credit-short.tsx).
  const short = own ? null : creditShort(p.root);
  if (short) {
    // A project just imported was marked as generating before this ran; it waits without a blueprint.
    if (p.blueprint.status === "generating") update(id, (q) => (q.blueprint = { status: "empty", startedAt: q.blueprint.startedAt }));
    return { ...getProject(id)!, short };
  }
  // An update still running would write its blueprint over this one when it ends,
  // and it reads the files cleared below: the new blueprint replaces it, so it stops.
  if (p.update?.status === "running" && p.update.pid && alive(p.update.pid)) stop(p.update.pid);
  // So do review runs, whose folders are cleared below.
  reviewPids(id).forEach(stop);
  const dir = projectDir(id);
  mkdirSync(dir, { recursive: true });
  // A fresh blueprint starts from the code as it is; what earlier updates saw goes.
  rmSync(join(dir, "base.json"), { force: true });
  rmSync(join(dir, "blueprint.base.json"), { force: true });
  rmSync(join(dir, "update.json"), { force: true });
  // A remake asks the model again: replayed replies and the old cut would give back the same blueprint.
  if (full) rmSync(join(dir, ".cache"), { recursive: true, force: true });
  // Turns and reviews are diffs against the old blueprint, which would read as nonsense against the new one.
  for (const f of ["changes.json", "snapshots", "reviews"]) rmSync(join(dir, f), { recursive: true, force: true });
  // The last run's progress would otherwise read as this one's until the
  // first stage overwrites it.
  rmSync(join(dir, "progress.json"), { force: true });
  rmSync(join(dir, "drafts.json"), { force: true });
  const log = openSync(join(dir, "generate.log"), "w");
  const child = spawn(
    process.execPath,
    // A quick blueprint in a few minutes, then each section written in full in its place (pipeline.ts, --fast).
    [...GENERATOR, p.root, "--name", id, "--out", dir, "--fast"],
    {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, SLOP_BACKEND: "claude-code", SLOP_EXPLAIN: p.explain ?? "full", ...(claude ? { SLOP_CLAUDE: claude } : {}), ...creditEnv(p.root) },
    },
  );
  closeSync(log);
  child.unref();
  const startedAt = new Date().toISOString();
  update(id, (q) => {
    q.blueprint = { ...q.blueprint, status: "generating", startedAt, pid: child.pid, finishedAt: undefined, error: undefined };
    q.update = undefined;
  });
  child.on("exit", (code) => update(id, (q) => finished(q, code === 0)));
  child.on("error", (e) =>
    update(id, (q) => {
      q.blueprint.status = "failed";
      q.blueprint.pid = undefined;
      q.blueprint.error = String(e);
    }),
  );
  return getProject(id);
}

/**
 * The section the reader has open in a blueprint whose sections are still being
 * written in full: the generator writes it next (pipeline.ts reads focus.json
 * before each section it starts). Only while that run is going.
 */
export function focus(id: string, section: string): boolean {
  const p = getProject(id);
  if (!p || p.blueprint.status !== "generating" || !/^[a-z0-9][a-z0-9-]*$/.test(section)) return false;
  writeFileSync(join(projectDir(id), "focus.json"), JSON.stringify({ id: section, at: new Date().toISOString() }) + "\n");
  return true;
}

export function cancel(id: string) {
  const p = getProject(id);
  if (!p?.blueprint.pid) return;
  update(id, (q) => (q.blueprint.status = "cancelled"));
  stop(p.blueprint.pid);
}

/**
 * End every run on a project: the blueprint, an update, the story and any reviews.
 * Returns their pids, to wait on before removing what they write into.
 */
function stopAll(id: string): number[] {
  const p = getProject(id);
  if (!p) return [];
  const pids: number[] = [];
  if (p.blueprint.pid) {
    cancel(id);
    pids.push(p.blueprint.pid);
  }
  // Forgotten before it is stopped, so its exit does not record it as failed.
  if (p.update?.status === "running" && p.update.pid) {
    update(id, (q) => (q.update = undefined));
    stop(p.update.pid);
    pids.push(p.update.pid);
  }
  const story = pidIn(join(projectDir(id), "story.pid"));
  if (story && alive(story)) {
    stop(story);
    pids.push(story);
  }
  for (const pid of reviewPids(id)) {
    stop(pid);
    pids.push(pid);
  }
  return pids;
}

const pidIn = (file: string) => {
  try {
    return Number(readFileSync(file, "utf8")) || undefined;
  } catch {
    return undefined;
  }
};

/** Review runs still going (blueprintReview). */
function reviewPids(id: string): number[] {
  const dir = join(projectDir(id), "reviews");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    // A finished review keeps its pid file, and once the pid is reused it names someone else's process.
    .filter((c) => !existsSync(join(dir, c, "update.json")))
    .map((c) => pidIn(join(dir, c, "review.pid")))
    .filter((pid): pid is number => !!pid && alive(pid));
}

/**
 * Turn a project's blueprint on or off. Off ends any run, update, story or review
 * in flight, so nothing more is spent on it, and keeps whatever blueprint is
 * already there. On catches up with the commits made while it was off.
 */
export function setPaused(id: string, paused: boolean, claude?: string) {
  const p = getProject(id);
  if (!p) return;
  if (paused) stopAll(id);
  update(id, (q) => (q.paused = paused || undefined));
  if (!paused) updateBlueprint(p.root, claude);
}

/** End a run started here and every `claude` it started: each is the leader of its own process group. */
function stop(pid: number) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

/**
 * Forget a project and its blueprint. The checkout itself is never touched, except
 * to unregister the review worktrees made in it. Its runs are stopped and
 * waited on first: one still ending would recreate the folder it writes into.
 */
export async function removeProject(id: string) {
  const root = getProject(id)?.root;
  // The id arrives from the page: `..` or a path would name a folder that is no project's, the vault itself among them.
  if (!root) return;
  const pids = stopAll(id);
  const v = readVault();
  v.projects = v.projects.filter((p) => p.id !== id);
  writeVault(v);
  // Polled, not blocked on: this server reaps the runs it started only while its loop turns.
  for (const end = Date.now() + 5000; pids.some(alive) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  pids.filter(alive).forEach(kill);
  const trees = join(projectDir(id), "worktrees");
  if (root && existsSync(trees)) {
    for (const c of readdirSync(trees)) git(root, "worktree", "remove", "--force", join(trees, c));
    rmSync(trees, { recursive: true, force: true });
    git(root, "worktree", "prune");
  }
  rmSync(projectDir(id), { recursive: true, force: true });
}

/** The last word for a run that did not end when asked. */
function kill(pid: number) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** What a finished update left in update.json. */
function updated(p: Project) {
  const u = p.update!;
  u.pid = undefined;
  u.finishedAt = new Date().toISOString();
  try {
    const r = JSON.parse(readFileSync(join(projectDir(p.id), "update.json"), "utf8"));
    if (Date.parse(r.finishedAt) < Date.parse(u.startedAt)) throw new Error("stale");
    u.status = r.ok ? "done" : "failed";
    u.changed = r.changed;
    u.sections = (r.sections ?? []).map((s: { title: string }) => s.title);
    u.outcome = (r.sections ?? []).map((s: { id: string; title: string; ok: boolean; removed?: boolean; added?: boolean }): UpdateSection => ({
      id: s.id,
      title: s.title,
      state: !s.ok ? "failed" : s.removed ? "removed" : s.added ? "added" : "updated",
    }));
    u.error = r.error;
  } catch {
    u.status = "failed";
    u.error = (() => {
      try {
        // Git's line-ending warnings fill the log on Windows and say nothing about why it stopped.
        const lines = readFileSync(join(projectDir(p.id), "update.log"), "utf8").trimEnd().split("\n").filter((l) => !l.startsWith("warning: in the working copy of"));
        return lines.slice(-12).join("\n");
      } catch {
        return "";
      }
    })() || "The update stopped without saying why.";
  }
  void sendRun(projectDir(p.id), "update", u.status === "done" ? "ok" : "failed");
  // Nothing to do: the open blueprint keeps reporting the run before.
  if (u.status === "done" && !u.sections?.length && u.last) Object.assign(u, u.last);
  u.last = undefined;
}

/** An agent's turn the blueprint follows: what it did and why (its transcript), and where it found the blueprint wrong. */
export interface Turn {
  transcript?: string;
  corrections: { section: string; note: string }[];
}

/**
 * A blueprint that follows its code: one exists, with the cut an update starts
 * from (scripts/generate/update.ts), no run is writing it, and its updates are
 * not turned off. A first run stopped after writing it still counts; a project
 * the reader chose not to map has none, and is left alone.
 */
export const follows = (p: Project) =>
  !p.paused && p.blueprint.status !== "generating" && !!blueprintFileOf(p.id) && existsSync(join(projectDir(p.id), ".cache", "cut.json"));

/**
 * Bring a project's blueprint up to the code in its checkout, redoing only what
 * changed or what an agent found wrong (scripts/generate/update.ts). Runs once
 * per commit: asked for when the checkout's HEAD moves, an agent's turn ends,
 * or the blueprint opens, it starts only if HEAD is not the commit the last
 * update ran at (or, before any, the blueprint's own). `force` (the reader
 * asking by hand) runs whatever HEAD is. A turn waits in turns.json for the
 * update that takes it. A blueprint still being made, or not made, is left
 * alone; one already updating runs again after. `opened`: asked by opening the
 * blueprint, not by anyone, so it runs with fewer Claudes at once and leaves one
 * far behind its code alone (--opened).
 */
export function updateBlueprint(root: string, claude?: string, turn?: Turn, force = false, opened = false): Project | undefined {
  const p = listProjects().find((x) => x.root === root);
  if (!p || !follows(p)) return p;
  if (turn) {
    const file = join(projectDir(p.id), "turns.json");
    let waiting: Turn[] = [];
    try {
      waiting = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      /* none waiting */
    }
    writeFileSync(file, JSON.stringify([...waiting, turn]) + "\n");
  }
  const head = git(root, "rev-parse", "HEAD");
  if (p.update?.status === "running") {
    // The one running already catches up with the code an open would ask about.
    if (!opened && (force || head !== p.update.head)) update(p.id, (q) => (q.update!.again = true));
    return getProject(p.id);
  }
  if (!force) {
    let last = p.update?.head;
    if (!last) {
      const made = (JSON.parse(readFileSync(blueprintFileOf(p.id)!, "utf8")) as { RUN?: { commit?: string } }).RUN?.commit;
      last = made ? git(root, "rev-parse", "--verify", "--quiet", `${made}^{commit}`) : undefined;
    }
    if (head === last) return p;
  }
  const dir = projectDir(p.id);
  const log = openSync(join(dir, "update.log"), "w");
  const child = spawn(
    process.execPath,
    [...GENERATOR, p.root, "--update", "--out", dir, ...(opened ? ["--opened"] : [])],
    {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        SLOP_BACKEND: "claude-code",
        SLOP_EXPLAIN: p.explain ?? "full",
        ...(claude ? { SLOP_CLAUDE: claude } : {}),
        ...(opened ? { SLOP_CONCURRENCY: process.env.SLOP_CONCURRENCY ?? "3" } : {}),
        ...creditEnv(),
      },
    },
  );
  closeSync(log);
  child.unref();
  update(p.id, (q) => (q.update = { status: "running", startedAt: new Date().toISOString(), pid: child.pid, head, last: lastResult(q.update) }));
  child.on("exit", () => {
    let again = false;
    update(p.id, (q) => {
      // Stopped by a fresh blueprint (generate), which forgot it.
      if (!q.update) return;
      again = Boolean(q.update.again);
      updated(q);
    });
    if (again) updateBlueprint(root, claude, undefined, true);
  });
  child.on("error", (e) =>
    update(p.id, (q) => {
      q.update = { ...q.update!, status: "failed", pid: undefined, error: String(e) };
    }),
  );
  return getProject(p.id);
}

/**
 * Tell the project's history in chapters (scripts/generate/story.ts), once,
 * in the background. A run already telling it is left to finish; its pid
 * beside the story is how a reload of the page still knows.
 */
export function tellStory(id: string, claude?: string): boolean {
  const p = getProject(id);
  if (!p || !blueprintFileOf(id) || telling(id)) return false;
  const dir = projectDir(id);
  const log = openSync(join(dir, "story.log"), "w");
  const child = spawn(process.execPath, [...GENERATOR, p.root, "--story", "--out", dir], {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, SLOP_BACKEND: "claude-code", ...(claude ? { SLOP_CLAUDE: claude } : {}), ...creditEnv() },
  });
  closeSync(log);
  child.unref();
  if (child.pid) writeFileSync(join(dir, "story.pid"), String(child.pid));
  child.on("exit", () => rmSync(join(dir, "story.pid"), { force: true }));
  return true;
}

/** Whether a story run is still going. */
/**
 * The blueprint as it would be after a branch or pull request: a copy of the
 * project's blueprint, updated against a checkout of the head commit, kept under
 * `reviews/<commit>/` for the diff to draw against (app/api/diff). The
 * checkout is a detached `git worktree` in the vault, removed when the run
 * ends, so the reader's own checkout and branches are never touched.
 *
 * Costs an update run, so only when the reader asks for it.
 */
export function blueprintReview(id: string, commit: string, claude?: string): ReviewBlueprint {
  const p = getProject(id);
  if (!p || !/^[0-9a-f]{40}$/.test(commit) || !blueprintFileOf(id)) return { status: "failed", error: "This blueprint cannot be updated." };
  const now = reviewBlueprint(id, commit);
  if (now.status === "running" || now.status === "done") return now;
  const out = join(projectDir(id), "reviews", commit);
  const tree = join(projectDir(id), "worktrees", commit);
  const drop = () => {
    try {
      execFileSync("git", ["-C", p.root, "worktree", "remove", "--force", tree], { stdio: "ignore", windowsHide: true });
    } catch {
      rmSync(tree, { recursive: true, force: true });
    }
  };
  // A run cut off by a restart leaves its checkout behind.
  if (existsSync(tree)) drop();
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  try {
    execFileSync("git", ["-C", p.root, "worktree", "add", "--detach", tree, commit], { stdio: "ignore", timeout: 120_000, windowsHide: true });
  } catch {
    return { status: "failed", error: "Could not check out that commit." };
  }
  // What the updater starts from: the blueprint, the cut and summaries it reuses,
  // and the code as the blueprint last saw it.
  for (const f of ["blueprint.json", "base.json", "index.json", ".cache"])
    if (existsSync(join(projectDir(id), f))) cpSync(join(projectDir(id), f), join(out, f), { recursive: true });
  // The worktree is the whole repository; the project may be a folder in it.
  const sub = execFileSync("git", ["-C", p.root, "rev-parse", "--show-prefix"], { encoding: "utf8", windowsHide: true }).trim();
  const log = openSync(join(out, "update.log"), "w");
  const child = spawn(process.execPath, [...GENERATOR, join(tree, sub), "--update", "--out", out], {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, SLOP_BACKEND: "claude-code", SLOP_EXPLAIN: p.explain ?? "full", ...(claude ? { SLOP_CLAUDE: claude } : {}), ...creditEnv() },
  });
  closeSync(log);
  child.unref();
  writeFileSync(join(out, "review.pid"), String(child.pid));
  child.on("exit", drop);
  child.on("error", drop);
  return { status: "running" };
}

export interface ReviewBlueprint {
  status: "none" | "running" | "done" | "failed";
  error?: string;
}

/** Whether the blueprint after `commit` exists, is being made, or failed. */
export function reviewBlueprint(id: string, commit: string): ReviewBlueprint {
  if (!/^[0-9a-f]{40}$/.test(commit)) return { status: "none" };
  const out = join(projectDir(id), "reviews", commit);
  try {
    const r = JSON.parse(readFileSync(join(out, "update.json"), "utf8")) as { ok?: boolean; error?: string };
    return r.ok === false ? { status: "failed", error: r.error } : { status: "done" };
  } catch {
    /* not finished */
  }
  try {
    if (alive(Number(readFileSync(join(out, "review.pid"), "utf8")))) return { status: "running" };
  } catch {
    return { status: "none" };
  }
  return { status: "failed", error: "The run stopped before it finished." };
}

export function telling(id: string): boolean {
  try {
    return alive(Number(readFileSync(join(projectDir(id), "story.pid"), "utf8")));
  } catch {
    return false;
  }
}

/** The project's blueprint file, if one has been made. */
export function blueprintFileOf(id: string): string | undefined {
  const f = join(projectDir(id), "blueprint.json");
  return existsSync(f) ? f : undefined;
}

/** How far a blueprint still being made has got (scripts/generate/pipeline.ts writes it). */
export interface Progress {
  startedAt: string;
  stage: string;
  /** When the run entered its current stage. */
  stageAt?: string;
  roots: { id: string; title: string; sub?: string; status: "queued" | "drafting" | "done" | "failed"; detail?: string }[];
  /** A quick blueprint first, then each section written in full in its place (pipeline.ts, --fast): stage "deepen" is the second part. */
  fast?: boolean;
  /** While the code is read: every file to read, those read so far in the order they were, and what the last few are for. */
  reading?: { files: string[]; read: string[]; recent: { path: string; purpose: string }[] };
  /** The generator's last line, when it has not written a progress file yet. */
  line?: string;
}

/**
 * How far a running update is, read off its log (scripts/generate/update.ts):
 * the sections it picked, once it has, and each one's state as it lands.
 */
export function updatingOf(id: string): { found: boolean; sections: UpdateSection[] } {
  const dir = projectDir(id);
  let log = "";
  try {
    log = readFileSync(join(dir, "update.log"), "utf8");
  } catch {
    return { found: false, sections: [] };
  }
  const picked = log.match(/^\d+ sections to redo: (.*)$/m);
  const ids = (picked?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const fresh = [...log.matchAll(/^ {2}new root (\S+):/gm)].map((m) => m[1]);
  let titles: Record<string, string> = {};
  if (fresh.length)
    try {
      const cut = JSON.parse(readFileSync(join(dir, ".cache", "cut.json"), "utf8")) as { roots: { id: string; title: string }[] };
      titles = Object.fromEntries(cut.roots.map((r) => [r.id, r.title]));
    } catch {
      /* the cut is being rewritten: the ids stand in */
    }
  const sections = new Map<string, UpdateSection>();
  for (const s of ids) sections.set(s, { id: s, state: "rewriting" });
  for (const s of fresh) sections.set(s, { id: s, title: titles[s], state: "rewriting" });
  for (const m of log.matchAll(/^ {2}(\S+): (updated|removed|added|FAILED)/gm)) {
    const s = sections.get(m[1]);
    if (s) s.state = m[2] === "FAILED" ? "failed" : (m[2] as UpdateSection["state"]);
  }
  return { found: Boolean(picked), sections: [...sections.values()] };
}

/**
 * What the list shows while a blueprint is being made. The generator's own
 * progress.json where there is one; until the first stage writes it — and for
 * a run started before this file existed — the log's last line.
 */
export function progressOf(id: string): Progress {
  const line = logTail(id, 1);
  try {
    const p = JSON.parse(readFileSync(join(projectDir(id), "progress.json"), "utf8")) as Progress;
    if (typeof p.stage === "string" && Array.isArray(p.roots)) return { ...p, line };
  } catch {
    /* not written yet, or unreadable: the log still says something */
  }
  return { startedAt: "", stage: "", roots: [], line };
}
