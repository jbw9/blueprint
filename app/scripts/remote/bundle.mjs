// usage (from the server snapshot, after `next build`): node scripts/remote/bundle.mjs
//   Builds what an SSH host runs (scripts/remote/blueprintd.ts) into remote/blueprintd.tgz, with its
//   version, a hash of everything in it, in remote/VERSION. The host needs nothing installed but a
//   shell and tar: Node is fetched for it (src-tauri/src/ssh.rs), and the terminals' pty addon ships
//   prebuilt for Linux here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

const PTY = "@homebridge/node-pty-prebuilt-multiarch";
const PTY_VERSION = "0.15.0";
const ARCHES = ["x64", "arm64"];

const root = process.cwd();
const out = join(root, "remote");
const stage = join(out, "stage");
const dist = ".next-remote";
rmSync(out, { recursive: true, force: true });

const node = process.execPath;
execFileSync(node, [join(root, "node_modules/next/dist/bin/next"), "build"], {
  stdio: "inherit",
  env: { ...process.env, BLUEPRINT_REMOTE_BUILD: "1" },
});
cpSync(join(root, dist, "standalone"), stage, { recursive: true, verbatimSymlinks: false, dereference: true });
cpSync(join(root, dist, "static"), join(stage, dist, "static"), { recursive: true });
// Tracing keeps only some of the server's own chunks (Turbopack's are loaded by name at run time): all of them go.
cpSync(join(root, dist, "server"), join(stage, dist, "server"), { recursive: true });

const esbuild = await import("esbuild");
const bundle = (entry, file, external = []) =>
  esbuild.build({
    entryPoints: [join(root, entry)],
    outfile: join(stage, file),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    external,
    // What CommonJS code bundled in (TypeScript's among it) expects of the module it is in.
    banner: {
      js: "import { createRequire as __bpRequire } from 'node:module'; import { fileURLToPath as __bpPath } from 'node:url'; import { dirname as __bpDir } from 'node:path'; const require = __bpRequire(import.meta.url); const __filename = __bpPath(import.meta.url); const __dirname = __bpDir(__filename);",
    },
    logLevel: "warning",
  });
await bundle("scripts/generate/run.mts", "scripts/generate/run.mjs", ["web-tree-sitter"]);
await bundle("scripts/remote/blueprintd.ts", "blueprintd.mjs", [PTY]);

for (const dir of ["scripts/generate/prompts", "scripts/generate/tags"]) cpSync(join(root, dir), join(stage, dir), { recursive: true });
for (const pkg of ["web-tree-sitter", "tree-sitter-wasms"]) {
  rmSync(join(stage, "node_modules", pkg), { recursive: true, force: true });
  cpSync(join(root, "node_modules", pkg), join(stage, "node_modules", pkg), { recursive: true, dereference: true });
}

const fetchTo = async (url, file) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
};
const ptyDir = join(stage, "node_modules", PTY);
mkdirSync(ptyDir, { recursive: true });
const tmp = join(out, "tmp");
mkdirSync(tmp, { recursive: true });
await fetchTo(`https://registry.npmjs.org/${PTY}/-/node-pty-prebuilt-multiarch-${PTY_VERSION}.tgz`, join(tmp, "pty.tgz"));
execFileSync("tar", ["xzf", "pty.tgz"], { cwd: tmp });
cpSync(join(tmp, "package"), ptyDir, { recursive: true });


mkdirSync(join(ptyDir, "prebuilds"), { recursive: true });
for (const arch of ARCHES) {
  const file = `prebuilds-linux-${arch}.tar.gz`;
  await fetchTo(`https://github.com/homebridge/node-pty-prebuilt-multiarch/releases/download/v${PTY_VERSION}/${file}`, join(tmp, file));
  execFileSync("tar", ["xzf", relative(join(ptyDir, "prebuilds"), join(tmp, file))], { cwd: join(ptyDir, "prebuilds") });
}
rmSync(tmp, { recursive: true, force: true });

const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(stage);
const nameOf = (f) => relative(stage, f).replaceAll("\\", "/");
const hash = createHash("sha256");
for (const f of files) hash.update(nameOf(f)).update("\0").update(readFileSync(f));
const version = hash.digest("hex").slice(0, 16);
writeFileSync(join(stage, "VERSION"), `${version}\n`);
files.push(join(stage, "VERSION"));
// Records of [path length u32][path][size u32][bytes], gzipped, unpacked on the host by Node itself
// (UNPACK in src-tauri/src/ssh.rs): no tar there is relied on.
const records = [];
for (const f of files) {
  const name = Buffer.from(nameOf(f));
  const body = readFileSync(f);
  const size = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  records.push(size(name.length), name, size(body.length), body);
}
writeFileSync(join(out, "blueprintd.gz"), gzipSync(Buffer.concat(records), { level: 9 }));
writeFileSync(join(out, "VERSION"), `${version}\n`);
rmSync(stage, { recursive: true, force: true });
rmSync(join(root, dist), { recursive: true, force: true });
console.log(`remote/blueprintd.gz ${version}`);
