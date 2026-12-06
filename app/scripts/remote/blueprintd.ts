/**
 * Blueprint's server on an SSH host (src-tauri/src/ssh.rs installs and starts it). It runs the app's
 * own Next server for the host's projects, and holds their terminals: each a pty that outlives the
 * connection, so a dropped tunnel loses nothing and the tab reattaches with its scrollback.
 *
 * Everything it starts gets the user's login environment, as their own terminal on the host would,
 * so their Claude Code, its login and its provider (Bedrock included) are the ones that run.
 *
 * Wire, on the pty port: frames of [kind u8][length u32 BE][payload], kind 1 JSON, 2 raw bytes. A
 * connection's first frame is JSON with the token and an `op`: `spawn`, `attach` or `call`; or
 * `connect`, after whose answer the connection carries a port of this host's, raw (a dev server's,
 * for the app's Preview).
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const HERE = dirname(process.argv[1]);
const RUN = join(HERE, "..", "run");
const VERSION = readFileSync(join(HERE, "VERSION"), "utf8").trim();
const SCROLLBACK = 512 * 1024;

type IPty = {
  pid: number;
  process: string;
  onData(f: (d: string) => void): void;
  onExit(f: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  resize(c: number, r: number): void;
  kill(sig?: string): void;
};
const pty: { spawn(file: string, args: string[], o: object): IPty } = createRequire(join(HERE, "package.json"))("@homebridge/node-pty-prebuilt-multiarch");

/** The user's login shell's environment, read once: what a terminal they open on this host has. */
export function loginEnv(): Record<string, string> {
  const shell = process.env.SHELL || "/bin/sh";
  const fence = `__blueprint_${randomBytes(4).toString("hex")}__`;
  const out = spawnSync(shell, ["-ilc", `printf '${fence}'; env -0; printf '${fence}'`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 15_000,
  });
  const body = (out.stdout ?? "").split(fence)[1];
  if (!body) return { ...process.env } as Record<string, string>;
  const env: Record<string, string> = {};
  for (const pair of body.split("\0")) {
    const at = pair.indexOf("=");
    if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
  }
  for (const k of ["SHLVL", "_", "PWD", "OLDPWD"]) delete env[k];
  return env;
}

const LOGIN = loginEnv();

/** The host's Claude Code where its PATH has none: where its installers put it (as src-tauri/src/remote_pty.rs looks). */
function claudeOffPath(): string | undefined {
  const found = spawnSync(LOGIN.SHELL || "/bin/sh", ["-c", "command -v claude"], { env: LOGIN as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  if (found.status === 0) return undefined;
  return [join(homedir(), ".local", "bin", "claude"), join(homedir(), ".claude", "local", "claude")].find((f) => existsSync(f));
}

function frame(kind: 1 | 2, payload: Buffer | string): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const head = Buffer.alloc(5);
  head.writeUInt8(kind, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

const json = (v: unknown) => frame(1, JSON.stringify(v));

/** Frames out of a socket's byte stream, however it splits them. */
function frames(socket: Socket, on: (kind: number, body: Buffer) => void) {
  let held = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    while (held.length >= 5) {
      const length = held.readUInt32BE(1);
      if (held.length < 5 + length) break;
      on(held.readUInt8(0), held.subarray(5, 5 + length));
      held = held.subarray(5 + length);
    }
  });
}

type Term = { pty: IPty; shell: string; scrollback: Buffer[]; size: number; watchers: Set<Socket>; exit?: number };
const terms = new Map<string, Term>();

function remember(t: Term, data: Buffer) {
  t.scrollback.push(data);
  t.size += data.length;
  while (t.size > SCROLLBACK && t.scrollback.length > 1) t.size -= t.scrollback.shift()!.length;
}

function startTerm(req: { argv?: string[]; env?: Record<string, string>; cwd?: string; cols?: number; rows?: number }): string {
  const env: Record<string, string> = { ...LOGIN, ...(req.env ?? {}) };
  if (env.BLUEPRINT_BIN) env.PATH = `${env.BLUEPRINT_BIN}:${LOGIN.PATH ?? "/usr/bin:/bin"}`;
  // The tab's zsh starts from Blueprint's ZDOTDIR, which loads the user's own from where it was.
  if (req.env?.ZDOTDIR && LOGIN.ZDOTDIR && LOGIN.ZDOTDIR !== req.env.ZDOTDIR) env.BLUEPRINT_ZDOTDIR = LOGIN.ZDOTDIR;
  const shell = LOGIN.SHELL || process.env.SHELL || "/bin/sh";
  const [file, ...args] = req.argv?.length ? req.argv : [shell, "-l"];
  const cwd = req.cwd && existsSync(req.cwd) ? req.cwd : homedir();
  const p = pty.spawn(file, args, { name: "xterm-256color", cols: Math.max(1, req.cols ?? 80), rows: Math.max(1, req.rows ?? 24), cwd, env });
  const id = randomBytes(8).toString("hex");
  const t: Term = { pty: p, shell: basename(file), scrollback: [], size: 0, watchers: new Set() };
  terms.set(id, t);
  p.onData((d) => {
    const data = Buffer.from(d, "utf8");
    remember(t, data);
    for (const w of t.watchers) w.write(frame(2, data));
  });
  p.onExit(({ exitCode }) => {
    t.exit = exitCode;
    for (const w of t.watchers) w.end(json({ exit: exitCode }));
    terms.delete(id);
  });
  return id;
}

function watch(id: string, socket: Socket) {
  const t = terms.get(id);
  if (!t) {
    socket.end(json({ error: "This terminal ended while Blueprint was away." }));
    return;
  }
  socket.write(json({ id }));
  if (t.size) socket.write(frame(2, Buffer.concat(t.scrollback)));
  t.watchers.add(socket);
  socket.on("close", () => t.watchers.delete(socket));
  frames(socket, (kind, body) => {
    if (kind === 2) return t.pty.write(body.toString("utf8"));
    const m = JSON.parse(body.toString("utf8"));
    if (m.resize) t.pty.resize(Math.max(1, m.resize[0]), Math.max(1, m.resize[1]));
    if (m.kill) {
      try {
        process.kill(-t.pty.pid, "SIGHUP");
      } catch {
        t.pty.kill("SIGHUP");
      }
    }
  });
}

/** Claude Code keeps a pasted image at `/tmp/claude-<uid>/<cwd, slugged>/<session>/images/<n>.<ext>`;
 * without the session, the newest conversation there that has image `n`. */
function pastedImage(cwd: string, session: string | null, n: string): string | null {
  const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
  let best: { when: number; path: string } | null = null;
  const list = (d: string) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const tmp of list("/tmp").filter((f) => f.startsWith("claude-"))) {
    const project = join("/tmp", tmp, slug);
    for (const s of session ? [session] : list(project)) {
      const images = join(project, s, "images");
      const f = list(images).find((x) => x.replace(/\.[^.]*$/, "") === n);
      if (!f) continue;
      const when = statSync(join(images, f)).mtimeMs;
      if (!best || when > best.when) best = { when, path: join(images, f) };
    }
  }
  return best?.path ?? null;
}

/** One-shot requests from the app: a tab's state files, and short commands in the login env. */
const calls: Record<string, (a: Record<string, unknown>) => unknown> = {
  /** What src-tauri/src/devices.rs reads to find a project's web apps: its folders a level or two
   * down (not `skip`), each one's `marks` that are there (package.json with its text), and whether
   * each has node_modules. Paths are from `root`, with `/`. */
  layout: ({ root, skip, groups, marks }) => {
    const top = String(root);
    const skipped = new Set(skip as string[]);
    const sub = (rel: string) => {
      try {
        return readdirSync(join(top, rel), { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !skipped.has(d.name))
          .map((d) => (rel ? `${rel}/${d.name}` : d.name));
      } catch {
        return [];
      }
    };
    const folders = ["", ...sub(""), ...(groups as string[]).flatMap((g) => sub(g))];
    const dirs: string[] = [];
    const files: Record<string, string> = {};
    for (const rel of folders) {
      if (rel) dirs.push(rel);
      if (existsSync(join(top, rel, "node_modules"))) dirs.push(rel ? `${rel}/node_modules` : "node_modules");
      for (const m of marks as string[]) {
        const at = join(top, rel, m);
        if (!existsSync(at)) continue;
        files[rel ? `${rel}/${m}` : m] = m === "package.json" ? readFileSync(at, "utf8") : "";
      }
    }
    return { dirs, files };
  },
  /** Whether nothing serves `port` here yet, as src-tauri/src/preview.rs asks of this computer. */
  portFree: async ({ port }) => {
    const s = createServer();
    return new Promise((done) => {
      s.once("error", () => done(false));
      s.listen(Number(port), "127.0.0.1", () => s.close(() => done(true)));
    });
  },
  freePort: () => freePort(),
  hello: () => ({ version: VERSION, home: homedir(), shell: LOGIN.SHELL ?? null, run: RUN }),
  /** A tab's files, by their suffix after the queue's name, and whether a program is in front of its shell. */
  snapshot: ({ queue, term }) => {
    const q = String(queue);
    const dir = dirname(q);
    const name = q.slice(dir.length + 1);
    const files: Record<string, string> = {};
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (f !== name && !f.startsWith(`${name}.`)) continue;
        try {
          files[f.slice(name.length)] = readFileSync(join(dir, f), "utf8");
        } catch {}
      }
    }
    const t = terms.get(String(term));
    let busy = false;
    try {
      busy = !!t && t.pty.process !== t.shell;
    } catch {}
    return { files, busy };
  },
  /** Files the app has read and taken, removed unless a hook wrote to one since. */
  take: ({ files }) => {
    for (const [p, was] of Object.entries(files as Record<string, string>)) {
      try {
        if (readFileSync(p, "utf8") === was) rmSync(p, { force: true });
      } catch {}
    }
    return null;
  },
  remove: ({ paths }) => {
    for (const p of paths as string[]) rmSync(p, { force: true });
    return null;
  },
  /** Scripts the tabs run, rewritten only where they differ, and the folders they write to. */
  install: ({ files, dirs }) => {
    for (const d of (dirs ?? []) as string[]) mkdirSync(d, { recursive: true, mode: 0o700 });
    for (const { path, text, mode } of files as { path: string; text: string; mode?: number }[]) {
      let same = false;
      try {
        same = readFileSync(path, "utf8") === text;
      } catch {}
      if (same) continue;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.part`, text);
      if (typeof mode === "number") chmodSync(`${path}.part`, mode);
      renameSync(`${path}.part`, path);
    }
    return null;
  },
  forget: ({ queue }) => {
    const q = String(queue);
    const dir = dirname(q);
    const name = q.slice(dir.length + 1);
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f === name || f.startsWith(`${name}.`)) rmSync(join(dir, f), { force: true });
    return null;
  },
  write: ({ path, text, append, mode, atomic }) => {
    const p = String(path);
    mkdirSync(dirname(p), { recursive: true });
    if (append) appendFileSync(p, String(text));
    else if (atomic) {
      writeFileSync(`${p}.part`, String(text));
      renameSync(`${p}.part`, p);
    } else writeFileSync(p, String(text));
    if (typeof mode === "number") chmodSync(p, mode);
    return null;
  },
  /** A file's bytes, each as the character of the same number (latin1). */
  bytes: ({ path }) => readFileSync(String(path)).toString("latin1"),
  /** The editor's save: refused as `stale` if the file changed since it read `expected`. */
  save: ({ path, text, expected }) => {
    if (readFileSync(String(path), "utf8") !== expected) throw new Error("stale");
    writeFileSync(String(path), String(text));
    return null;
  },
  /** Where a path a terminal at `cwd` printed points, if it is a file (src-tauri/src/files.rs). */
  resolve: ({ text, cwd, session }) => {
    const t = String(text);
    const image = /^\[Image #(\d+)\]$/.exec(t);
    if (image) return pastedImage(String(cwd), typeof session === "string" ? session : null, image[1]);
    const p = t.startsWith("~/") ? join(homedir(), t.slice(2)) : resolve(String(cwd), t);
    try {
      return statSync(p).isFile() ? realpathSync(p) : null;
    } catch {
      return null;
    }
  },
  read: ({ path }) => {
    try {
      return readFileSync(String(path), "utf8");
    } catch {
      return null;
    }
  },
  dirs: ({ path }) => {
    const at = resolve(homedir(), String(path || "~").replace(/^~(?=$|\/)/, homedir()));
    const dirs = readdirSync(at, { withFileTypes: true })
      .filter((d) => d.isDirectory() || (d.isSymbolicLink() && existsSync(join(at, d.name, "."))))
      .map((d) => d.name)
      .filter((n) => !n.startsWith("."))
      .sort((a, b) => a.localeCompare(b));
    return { path: at, dirs };
  },
  run: ({ script, cwd }) => {
    const out = spawnSync(LOGIN.SHELL || "/bin/sh", ["-c", String(script)], {
      encoding: "utf8",
      cwd: typeof cwd === "string" && existsSync(cwd) ? cwd : homedir(),
      env: LOGIN as NodeJS.ProcessEnv,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
  },
};

function serve(token: string): Server {
  return createServer((socket) => {
    let first = true;
    socket.on("error", () => {});
    frames(socket, (kind, body) => {
      if (!first) return;
      first = false;
      socket.removeAllListeners("data");
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(body.toString("utf8"));
      } catch {
        return socket.destroy();
      }
      if (kind !== 1 || m.token !== token) return socket.end(json({ error: "Not paired with this host's Blueprint." }));
      if (m.op === "spawn") return watch(startTerm(m as never), socket);
      if (m.op === "attach") return watch(String(m.id), socket);
      if (m.op === "call") {
        socket.setNoDelay(true);
        const answer = async (raw: Record<string, unknown>) => {
          const fn = calls[String(raw.fn)];
          try {
            if (!fn) throw new Error(`No call ${String(raw.fn)}`);
            return { seq: raw.seq, value: (await fn((raw.args ?? {}) as Record<string, unknown>)) ?? null };
          } catch (e) {
            return { seq: raw.seq, error: e instanceof Error ? e.message : String(e) };
          }
        };
        // One at a time, in order: the app waits on each answer before it asks again.
        let queue = answer(m).then((a) => void socket.write(json(a)));
        frames(socket, (k, b) => {
          if (k === 1) queue = queue.then(() => answer(JSON.parse(b.toString("utf8")))).then((a) => void socket.write(json(a)));
        });
        return;
      }
      if (m.op === "connect") {
        // A dev server started on `localhost` may listen on IPv6 alone.
        const reach = (hosts: string[]) => {
          const target = connect(Number(m.port), hosts[0]);
          let open = false;
          target.once("connect", () => {
            open = true;
            socket.write(json({ ok: true }));
            socket.pipe(target);
            target.pipe(socket);
          });
          target.on("error", (e) => (open ? socket.destroy() : hosts.length > 1 ? reach(hosts.slice(1)) : socket.end(json({ error: e.message }))));
          socket.on("close", () => target.destroy());
        };
        socket.on("error", () => socket.destroy());
        reach(["127.0.0.1", "::1"]);
        return;
      }
      socket.end(json({ error: `No op ${String(m.op)}` }));
    });
  });
}

const listen = (server: Server) =>
  new Promise<number>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port));
  });

async function freePort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise((d) => s.close(d));
  return port;
}

async function main() {
  mkdirSync(RUN, { recursive: true, mode: 0o700 });
  // A tab's files outlive nothing but its terminal, and a new daemon has none yet.
  rmSync(join(homedir(), ".blueprint-remote", "tabs"), { recursive: true, force: true });
  const token = randomBytes(24).toString("hex");
  const ptyPort = await listen(serve(token));
  const webPort = await freePort();
  const vault = join(homedir(), ".blueprint-remote", "vault");
  const claude = claudeOffPath();
  const next = spawn(process.execPath, [join(HERE, "server.js")], {
    cwd: HERE,
    env: {
      ...LOGIN,
      PORT: String(webPort),
      HOSTNAME: "127.0.0.1",
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      BLUEPRINT_VAULT: vault,
      BLUEPRINT_REMOTE_TOKEN: token,
      BLUEPRINT_GENERATOR: join(HERE, "scripts", "generate", "run.mjs"),
      ...(claude ? { SLOP_CLAUDE: claude } : {}),
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  next.on("exit", (code) => {
    console.error(`next exited (${code})`);
    process.exit(1);
  });
  const state = join(RUN, "state.json");
  writeFileSync(`${state}.part`, JSON.stringify({ pid: process.pid, version: VERSION, token, pty: ptyPort, web: webPort }), { mode: 0o600 });
  renameSync(`${state}.part`, state);
  const end = () => {
    for (const t of terms.values()) t.pty.kill("SIGHUP");
    next.kill();
    rmSync(state, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", end);
  process.on("SIGINT", end);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
