import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { api } from "@/lib/server/api";
import { creditOn, signedInDevice } from "@/lib/server/credit";
import { VERSION } from "@/lib/server/update";

/**
 * Run reports for the admin dashboard (blpr.dev/admin, scripts/api/admin.mjs).
 * Each finished blueprint run sends what its report says, the end of its log and the
 * generator version, under an id that names this install and, while it is signed in to
 * Blueprint credit, the GitHub account it is signed in as (by its credit device id). The
 * app being open is reported the same way (`ping`), whichever Claude it uses, so the
 * dashboard counts people who never make a blueprint, or never use the credit. On
 * unless turned off in Settings; the choice lives beside the vault so the
 * server, which sends them, can read it.
 */

interface Telemetry {
  installId: string;
  off?: boolean;
}

async function file() {
  const { VAULT } = await import("@/lib/server/vault");
  return join(VAULT, "telemetry.json");
}

export async function readTelemetry(): Promise<Telemetry> {
  const f = await file();
  try {
    const t = JSON.parse(readFileSync(f, "utf8")) as Telemetry;
    if (typeof t.installId === "string") return t;
  } catch {
    /* first run, or unreadable: start a new id */
  }
  const t = { installId: randomUUID() };
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, JSON.stringify(t) + "\n");
  return t;
}

export async function setTelemetry(on: boolean) {
  const t = await readTelemetry();
  writeFileSync(await file(), JSON.stringify({ ...t, off: on ? undefined : true }) + "\n");
}

const json = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

const tail = (path: string) => {
  try {
    return readFileSync(path, "utf8").split("\n").slice(-300).join("\n");
  } catch {
    return "";
  }
};

/**
 * Send one finished run; never throws, never waits on the reader. `startedAt` is when the run began:
 * report.json and update.json keep what an earlier run left, so an update that failed before its end,
 * or found nothing to change, must not report that run's cost as its own. Named by its start, so a run
 * the app reports twice (or two servers on one vault both see end) counts once.
 */
export async function sendRun(dir: string, kind: "generate" | "update", status: string, startedAt?: string) {
  try {
    const t = await readTelemetry();
    if (t.off) return;
    const report = json(join(dir, "report.json"));
    const blueprint = json(join(dir, "blueprint.json"));
    const started = Date.parse(startedAt ?? "");
    const after = (at?: string) => !!at && !(Date.parse(at) < started);
    const entry = kind === "update" ? report?.updates?.at(-1) : null;
    const last = after(entry?.at) ? entry : null;
    const ended = kind === "update" ? json(join(dir, "update.json")) : null;
    const result = after(ended?.finishedAt) ? ended : null;
    const r = {
      install_id: t.installId,
      device: (await signedInDevice().catch(() => null)) ?? undefined,
      app_version: VERSION ?? "source",
      mapper_version: kind === "update" ? last?.mapperVersion : (report?.mapperVersion ?? blueprint?.RUN?.mapperVersion),
      kind,
      status,
      repo: report?.repo ?? blueprint?.RUN?.repo,
      repo_commit: report?.commit ?? blueprint?.RUN?.commit,
      backend: report?.backend,
      mode: kind === "update" ? "update" : report?.mode,
      files: blueprint?.RUN?.files,
      quick_s: kind === "update" ? undefined : report?.elapsed?.quick,
      total_s: kind === "update" ? (last?.seconds ?? result?.seconds) : report?.elapsed?.total,
      usd: kind === "update" ? (last?.usd ?? result?.usd) : report?.usd,
      models: report?.models ?? blueprint?.RUN?.models,
      report: kind === "update" ? (last ?? undefined) : report,
      log_tail: tail(join(dir, kind === "update" ? "update.log" : "generate.log")),
      run_key: startedAt ? `${kind}:${basename(dir)}:${startedAt}` : undefined,
    };
    await api("/rpc/bp_record_run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ r }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* a report lost is fine; the run is the reader's, not ours */
  }
}

const HOURS = 3600_000;
const checkin = ((globalThis as { __blueprintCheckin?: { at: number } }).__blueprintCheckin ??= { at: 0 });

/**
 * Tells the dashboard this machine has Blueprint open, whichever Claude it uses: the first time it is
 * asked after the server starts, then every 6 hours. The status bar asks about updates every minute
 * while the app is open (app/api/update), which is what calls this. A report lost is tried again in 30
 * minutes. On unless run reports are turned off.
 */
export async function ping() {
  if (Date.now() - checkin.at < 6 * HOURS) return;
  checkin.at = Date.now();
  try {
    const t = await readTelemetry();
    if (t.off) {
      checkin.at = 0;
      return;
    }
    const r = await api("/rpc/bp_ping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        install_id: t.installId,
        device: (await signedInDevice().catch(() => null)) ?? undefined,
        app_version: VERSION ?? "source",
        os: ({ darwin: "macOS", win32: "Windows", linux: "Linux" } as Record<string, string>)[process.platform] ?? process.platform,
        arch: process.arch,
        credit: await creditOn(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) checkin.at = Date.now() - 5.5 * HOURS;
  } catch {
    checkin.at = Date.now() - 5.5 * HOURS;
  }
}
