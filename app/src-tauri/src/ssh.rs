//! Projects on another computer, reached over SSH. The system's own `ssh` does
//! every connection, so whatever `~/.ssh/config` says for a host (keys, agent,
//! ProxyJump, known_hosts) holds in Blueprint as it does in a terminal.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The `ssh` a terminal would run: Windows' own OpenSSH, which reads
/// `%USERPROFILE%\.ssh` and its ssh-agent service, before any other on PATH.
pub fn program() -> PathBuf {
    #[cfg(windows)]
    {
        let own = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join(r"System32\OpenSSH\ssh.exe");
        if own.is_file() {
            return own;
        }
    }
    PathBuf::from("ssh")
}

/// `ssh` to `host`, never asking on the terminal it does not have: a question
/// it would need answered fails the call instead.
pub fn command(host: &str) -> Command {
    command_with(&[], host)
}

/// `command`, with `options` for ssh itself before the host.
pub fn command_with(options: &[String], host: &str) -> Command {
    let mut cmd = crate::proc::command(program());
    cmd.args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]);
    cmd.args(options).args(["--", host]);
    cmd
}

/// Runs `script` with `sh` on `host`, sent on stdin so nothing in it is
/// quoted twice. Its stdout, or why it failed.
pub fn run(host: &str, script: &str) -> Result<String, String> {
    use std::io::Write;
    let mut child = command(host)
        .arg("exec sh -s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't run ssh: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("ssh took no input")?;
    let script = script.to_string();
    let writer = std::thread::spawn(move || stdin.write_all(script.as_bytes()));
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let _ = writer.join();
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(failure(&String::from_utf8_lossy(&out.stderr), out.status.code()))
    }
}

/// What ssh said, in the words a user can act on.
fn failure(stderr: &str, code: Option<i32>) -> String {
    let said = stderr.lines().map(str::trim).rfind(|l| !l.is_empty() && !l.starts_with("Warning: Permanently added")).unwrap_or("");
    let hint = if said.contains("Host key verification failed") {
        " Connect once with ssh in a terminal to trust this host's key."
    } else if said.contains("Permission denied") {
        " Add your key to ssh-agent, or name it with IdentityFile in ~/.ssh/config."
    } else {
        ""
    };
    match code {
        Some(255) | None => format!("ssh couldn't connect: {said}{hint}"),
        Some(c) => format!("The command on the host failed ({c}): {said}"),
    }
}

/// The hosts `~/.ssh/config` names, Include files followed, without patterns.
pub fn hosts() -> Vec<String> {
    let Some(dir) = crate::proc::home().map(|h| h.join(".ssh")) else { return Vec::new() };
    let mut out = Vec::new();
    read_config(&dir.join("config"), &dir, &mut out, 0);
    out
}

fn read_config(file: &Path, dir: &Path, out: &mut Vec<String>, depth: u8) {
    let Ok(text) = std::fs::read_to_string(file) else { return };
    for line in text.lines() {
        let Some((key, rest)) = directive(line) else { continue };
        match key.to_ascii_lowercase().as_str() {
            "host" => {
                for name in rest.split_whitespace() {
                    if !name.contains(['*', '?', '!']) && !out.iter().any(|n| n == name) {
                        out.push(name.to_string());
                    }
                }
            }
            "include" if depth < 8 => {
                for pattern in rest.split_whitespace() {
                    for file in included(pattern, dir) {
                        read_config(&file, dir, out, depth + 1);
                    }
                }
            }
            _ => {}
        }
    }
}

/// `Key value` or `Key=value`, comments and blank lines skipped.
fn directive(line: &str) -> Option<(&str, &str)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let rest = line[end..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
    Some((&line[..end], rest.trim()))
}

/// The files an `Include` names: `~` is home, a relative path is under
/// `~/.ssh`, and a `*` in the file's own name matches any run of characters.
fn included(pattern: &str, dir: &Path) -> Vec<PathBuf> {
    let path = match pattern.strip_prefix("~/") {
        Some(rest) => dir.parent().map_or_else(|| dir.join(rest), |home| home.join(rest)),
        None if Path::new(pattern).is_absolute() => PathBuf::from(pattern),
        None => dir.join(pattern),
    };
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if !name.contains('*') {
        return vec![path];
    }
    let Some(parent) = path.parent() else { return Vec::new() };
    let mut files: Vec<PathBuf> = std::fs::read_dir(parent)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.file_name().is_some_and(|n| matches(&name, &n.to_string_lossy())))
        .collect();
    files.sort();
    files
}

fn matches(pattern: &str, name: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if !name.starts_with(first) || name.len() < first.len() + last.len() || !name.ends_with(last) {
        return false;
    }
    let mut at = first.len();
    let end = name.len() - last.len();
    for part in &parts[1..parts.len() - 1] {
        match name[at..end].find(part) {
            Some(i) => at += i + part.len(),
            None => return false,
        }
    }
    true
}

/// A port on this computer that nothing holds right now.
pub fn free_local_port() -> std::io::Result<u16> {
    Ok(std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

/// One `ssh -N` carrying a host's forwards: each `local` port here reaches a
/// port on the host, and each `remote` port on the host reaches one here. It
/// is started again whenever it ends, after waits that grow while it keeps
/// failing, until it is dropped.
pub struct Tunnel {
    up: std::sync::Arc<std::sync::atomic::AtomicBool>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    child: std::sync::Arc<std::sync::Mutex<Option<std::process::Child>>>,
}

/// What a tunnel forwards now: (local, remote), or None to keep the last.
pub type Refresh = Box<dyn Fn() -> Option<(Vec<Forward>, Vec<Forward>)> + Send>;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Forward {
    pub here: u16,
    pub there: u16,
}

const WAITS: [u64; 9] = [1, 2, 5, 5, 10, 10, 10, 30, 30];

impl Tunnel {
    /// Asks `refresh` before every start after the first for the ports on the host the
    /// forwards reach now: its server may have started again elsewhere. The ports here stay.
    pub fn following(host: &str, local: Vec<Forward>, remote: Vec<Forward>, refresh: Option<Refresh>) -> Tunnel {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        let up = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let child: Arc<Mutex<Option<std::process::Child>>> = Arc::new(Mutex::new(None));
        let args_of = |local: &[Forward], remote: &[Forward]| {
            let mut args: Vec<String> = vec!["-N".into(), "-o".into(), "ExitOnForwardFailure=yes".into()];
            for f in local {
                args.extend(["-L".into(), format!("127.0.0.1:{}:127.0.0.1:{}", f.here, f.there)]);
            }
            for f in remote {
                args.extend(["-R".into(), format!("127.0.0.1:{}:127.0.0.1:{}", f.there, f.here)]);
            }
            args
        };
        let mut args = args_of(&local, &remote);
        let probe: Vec<u16> = local.iter().map(|f| f.here).collect();
        let (host, t_up, t_stop, t_child) = (host.to_string(), up.clone(), stop.clone(), child.clone());
        std::thread::spawn(move || {
            let mut failures = 0usize;
            let mut first = true;
            while !t_stop.load(Ordering::SeqCst) {
                let started = std::time::Instant::now();
                if !first {
                    if let Some((l, r)) = refresh.as_ref().and_then(|f| f()) {
                        args = args_of(&l, &r);
                    }
                }
                first = false;
                let spawned = command_with(&args, &host).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
                if let Ok(c) = spawned {
                    *t_child.lock().unwrap() = Some(c);
                    loop {
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        let ended = t_child.lock().unwrap().as_mut().is_none_or(|c| !matches!(c.try_wait(), Ok(None)));
                        if ended || t_stop.load(Ordering::SeqCst) {
                            break;
                        }
                        let listening = probe.iter().all(|p| std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], *p).into(), std::time::Duration::from_millis(200)).is_ok());
                        t_up.store(listening, Ordering::SeqCst);
                    }
                    t_up.store(false, Ordering::SeqCst);
                    if let Some(mut c) = t_child.lock().unwrap().take() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                }
                if started.elapsed() > std::time::Duration::from_secs(60) {
                    failures = 0;
                }
                let wait = WAITS[failures.min(WAITS.len() - 1)];
                failures += 1;
                for _ in 0..wait * 4 {
                    if t_stop.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            }
        });
        Tunnel { up, stop, child }
    }

    pub fn is_up(&self) -> bool {
        self.up.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Waits up to `limit` for every local forward to answer.
    pub fn wait_up(&self, limit: std::time::Duration) -> bool {
        let deadline = std::time::Instant::now() + limit;
        while std::time::Instant::now() < deadline {
            if self.is_up() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        false
    }

    /// Ends the current ssh so the next one starts at once: after the
    /// computer wakes, the old connection is usually dead without knowing it.
    pub fn restart(&self) {
        if let Some(c) = self.child.lock().unwrap().as_mut() {
            let _ = c.kill();
        }
    }

    /// Ends the tunnel for good.
    pub fn close(&self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        self.restart();
    }

    pub fn is_closed(&self) -> bool {
        self.stop.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.close();
    }
}

const NODE_VERSION: &str = "v26.14.0";
const NODE_SHA256: [(&str, &str); 2] = [
    ("x64", "a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c"),
    ("arm64", "206121672327663b8b41d73a3a72bd412f4e5d336aad55cbdb3abe4af06787c7"),
];

/// Unpacks scripts/remote/bundle.mjs's records into a folder, refusing any path that leaves it.
const UNPACK: &str = r#"const [src, dst] = process.argv.slice(2), fs = require("fs"), path = require("path");
const b = require("zlib").gunzipSync(fs.readFileSync(src)), root = path.resolve(dst);
for (let i = 0; i < b.length; ) {
  const n = b.readUInt32BE(i), name = b.toString("utf8", i + 4, i + 4 + n), size = b.readUInt32BE(i + 4 + n);
  const to = path.resolve(root, name), at = i + 8 + n;
  if (!to.startsWith(root + path.sep)) throw new Error(`bad path ${name}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, b.subarray(at, at + size));
  i = at + size;
}"#;

/// Installs what it can and starts blueprintd, then prints `STATE <json>`; or prints
/// `NEED node <arch>` or `NEED bundle` for what only this computer can send.
fn start_script(version: &str) -> String {
    let sums = NODE_SHA256.iter().map(|(a, s)| format!("{a}) sum={s} ;;")).collect::<Vec<_>>().join(" ");
    format!(
        r#"set -e
R="$HOME/.blueprint-remote"; V={version}; N={NODE_VERSION}
case $(uname -m) in x86_64|amd64) a=x64 ;; aarch64|arm64) a=arm64 ;; *) echo "FAIL Blueprint runs on 64-bit Linux hosts; this one is $(uname -sm)."; exit 0 ;; esac
[ "$(uname -s)" = Linux ] || {{ echo "FAIL Blueprint runs on 64-bit Linux hosts; this one is $(uname -sm)."; exit 0; }}
case $a in {sums} esac
mkdir -p "$R/run" "$R/tmp"; chmod 700 "$R"
l="$R/run/start.lock"; i=0
until mkdir "$l" 2>/dev/null; do i=$((i+1)); [ $i -gt 600 ] && {{ rmdir "$l" 2>/dev/null || true; i=0; }}; sleep 0.1; done
trap 'rmdir "$l" 2>/dev/null' EXIT
node="$R/node-$N-linux-$a/bin/node"
if [ ! -x "$node" ]; then
  t="$R/tmp/node-$N-linux-$a.tar.gz"
  if [ ! -s "$t" ]; then
    u="https://nodejs.org/dist/$N/node-$N-linux-$a.tar.gz"
    (command -v curl >/dev/null && curl -fsSL --max-time 120 -o "$t.part" "$u") || (command -v wget >/dev/null && wget -q -T 120 -O "$t.part" "$u") || {{ rm -f "$t.part"; echo "NEED node $a"; exit 0; }}
    mv "$t.part" "$t"
  fi
  [ "$(sha256sum "$t" | cut -d' ' -f1)" = "$sum" ] || {{ rm -f "$t"; echo "NEED node $a"; exit 0; }}
  rm -rf "$R/node.part"; mkdir -p "$R/node.part"
  tar xzf "$t" -C "$R/node.part" 2>/dev/null || {{ rm -rf "$R/node.part"; mkdir -p "$R/node.part"; python3 -m tarfile -e "$t" "$R/node.part" 2>/dev/null; }} || {{ echo "FAIL Couldn't unpack Node on this host: its tar failed, and there is no python3 to do it."; exit 0; }}
  rm -rf "$R/node-$N-linux-$a"; mv "$R/node.part/node-$N-linux-$a" "$R/"; rm -rf "$R/node.part" "$t"
  [ -x "$node" ] || {{ echo "FAIL Node unpacked, but $node isn't there."; exit 0; }}
fi
if [ ! -f "$R/$V/VERSION" ]; then
  b="$R/tmp/bundle-$V.gz"
  [ -s "$b" ] || {{ echo "NEED bundle"; exit 0; }}
  rm -rf "$R/$V.part"
  "$node" - "$b" "$R/$V.part" <<'JS'
{UNPACK}
JS
  rm -rf "$R/$V"; mv "$R/$V.part" "$R/$V"; rm -f "$b"
fi
s="$R/run/state.json"
if [ -f "$s" ]; then
  pid=$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$s")
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    if grep -q "\"version\":\"$V\"" "$s"; then echo "STATE $(cat "$s")"; exit 0; fi
    kill "$pid" 2>/dev/null || true; sleep 1
  fi
  rm -f "$s"
fi
nohup "$node" "$R/$V/blueprintd.mjs" >"$R/run/blueprintd.log" 2>&1 </dev/null &
i=0; while [ ! -s "$s" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done
[ -s "$s" ] && echo "STATE $(cat "$s")" || echo "FAIL Blueprint's server on this host didn't start: $(tail -n 3 "$R/run/blueprintd.log" | tr '\n' ' ')"
for d in "$R"/*/; do b=$(basename "$d"); case $b in "$V"|run|tmp|vault|node-*) ;; *) if [ -f "$d/VERSION" ]; then rm -rf "$d"; fi ;; esac; done
exit 0
"#
    )
}

/// Sends `file` to `remote_path` on `host` through ssh's stdin, whole or not at all.
fn upload(host: &str, file: &Path, remote_dir: &str, name: &str) -> Result<(), String> {
    let script = format!("set -e; mkdir -p \"{remote_dir}\"; cat > \"{remote_dir}/{name}.part\"; mv \"{remote_dir}/{name}.part\" \"{remote_dir}/{name}\"");
    let input = std::fs::File::open(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let out = command(host).arg(script).stdin(input).stdout(Stdio::null()).stderr(Stdio::piped()).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(failure(&String::from_utf8_lossy(&out.stderr), out.status.code()))
    }
}

/// What this build sends to hosts: the bundle (scripts/remote/bundle.mjs) and its version, and
/// where Node is kept here for a host that can't download it.
#[derive(Clone)]
pub struct Install {
    tgz: PathBuf,
    version: String,
    cache: PathBuf,
    /// The app's data folder, where the server reads which tunnel reaches which host (lib/server/hosts.ts).
    vault: PathBuf,
}

impl Install {
    pub fn of(app: &tauri::AppHandle) -> Result<Install, String> {
        use tauri::Manager;
        let dir = if cfg!(debug_assertions) {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("remote")
        } else {
            app.path().app_data_dir().map_err(|e| e.to_string())?.join("server").join("remote")
        };
        let vault = app.path().app_data_dir().map_err(|e| e.to_string())?;
        Install::from(&dir, app.path().app_cache_dir().map_err(|e| e.to_string())?.join("ssh"), vault)
    }

    fn from(dir: &Path, cache: PathBuf, vault: PathBuf) -> Result<Install, String> {
        let version = std::fs::read_to_string(dir.join("VERSION")).map_err(|_| {
            format!("Blueprint's server for SSH hosts isn't built. Run `node scripts/remote/bundle.mjs` in the app folder ({}).", dir.display())
        })?;
        Ok(Install { tgz: dir.join("blueprintd.gz"), version: version.trim().to_string(), cache, vault })
    }
}

/// Node for `arch`, fetched here when the host can't reach nodejs.org itself.
fn node_tarball(dir: &Path, arch: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("node-{NODE_VERSION}-linux-{arch}.tar.gz"));
    if !file.is_file() {
        let url = format!("https://nodejs.org/dist/{NODE_VERSION}/node-{NODE_VERSION}-linux-{arch}.tar.gz");
        let part = file.with_extension("part");
        let ok = crate::proc::command("curl").args(["-fsSL", "--max-time", "300", "-o"]).arg(&part).arg(&url).status().is_ok_and(|s| s.success());
        if !ok {
            let _ = std::fs::remove_file(&part);
            return Err(format!("Neither the host nor this computer could download Node from {url}."));
        }
        std::fs::rename(&part, &file).map_err(|e| e.to_string())?;
    }
    Ok(file)
}

#[derive(serde::Deserialize, Clone, Debug)]
pub struct DaemonState {
    token: String,
    pty: u16,
    web: u16,
}

/// blueprintd started on `host`, installing Node and the bundle first where needed.
fn start_daemon(install: &Install, host: &str) -> Result<DaemonState, String> {
    let (tgz, version) = (&install.tgz, &install.version);
    let mut sent = (false, false);
    loop {
        let out = run(host, &start_script(version))?;
        let line = out.lines().rev().find(|l| l.starts_with("STATE ") || l.starts_with("NEED ") || l.starts_with("FAIL ")).unwrap_or("").to_string();
        if let Some(json) = line.strip_prefix("STATE ") {
            return serde_json::from_str(json).map_err(|e| format!("blueprintd's state: {e}"));
        }
        if let Some(why) = line.strip_prefix("FAIL ") {
            return Err(why.to_string());
        }
        match line.strip_prefix("NEED ").map(|n| n.split_whitespace().collect::<Vec<_>>()).as_deref() {
            Some(["node", arch]) if !sent.0 => {
                let file = node_tarball(&install.cache, arch)?;
                upload(host, &file, "$HOME/.blueprint-remote/tmp", &format!("node-{NODE_VERSION}-linux-{arch}.tar.gz"))?;
                sent.0 = true;
            }
            Some(["bundle"]) if !sent.1 => {
                upload(host, tgz, "$HOME/.blueprint-remote/tmp", &format!("bundle-{version}.gz"))?;
                sent.1 = true;
            }
            _ => return Err(format!("Blueprint couldn't set itself up on {host}: {}", out.trim())),
        }
    }
}

/// A host Blueprint is connected to: its blueprintd, and the tunnel to it. The tunnel's local
/// ports stay the same across reconnects, so what the page and the tabs hold keeps working.
pub struct Remote {
    pub host: String,
    pub web: u16,
    pub pty: u16,
    /// The port on the host that reaches this app's preview tools (mcp.rs): this connection's own,
    /// so two apps on one host never ask for the same, and kept across reconnects, so a Claude
    /// started there keeps reaching them.
    mcp: u16,
    /// blueprintd as last started: its token and ports there change when it starts again.
    state: std::sync::Arc<std::sync::Mutex<DaemonState>>,
    tunnel: Tunnel,
    calls: std::sync::Mutex<Option<std::net::TcpStream>>,
    seq: std::sync::atomic::AtomicU64,
}

static REMOTES: std::sync::Mutex<Option<std::collections::HashMap<String, std::sync::Arc<Remote>>>> = std::sync::Mutex::new(None);
static CONNECTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The host's connection, made once and kept; after a failure the next call tries afresh.
pub fn connect(install: &Install, host: &str) -> Result<std::sync::Arc<Remote>, String> {
    let _one = CONNECTING.lock().unwrap();
    if let Some(r) = remote(host) {
        return Ok(r);
    }
    let state = start_daemon(install, host)?;
    let mcp_here = crate::mcp::port().ok_or("Blueprint's preview tools haven't started.")?;
    connect_with(Some(install.clone()), host, state, mcp_here)
}

/// Where this app's server finds the host's tunnel and token (lib/server/hosts.ts's hosts.json).
/// Ports here that reach a port on a host, by host and port there.
static FORWARDS: std::sync::Mutex<Option<std::collections::HashMap<(String, u16), u16>>> = std::sync::Mutex::new(None);

/// A port here that reaches `port` on `host` (a dev server there, for the Preview), through the
/// host's blueprintd and the tunnel to it: no login of its own, and it follows the tunnel through
/// reconnects. The same port each time it is asked for.
/// Whether `here` is a port of this computer's that reaches a port on `host` (`forward`).
pub fn forwarded(host: &str, here: u16) -> bool {
    FORWARDS.lock().unwrap().as_ref().is_some_and(|f| f.iter().any(|((h, _), p)| h == host && *p == here))
}

pub fn forward(host: &str, port: u16) -> std::io::Result<u16> {
    let key = (host.to_string(), port);
    if let Some(here) = FORWARDS.lock().unwrap().as_ref().and_then(|f| f.get(&key)) {
        return Ok(*here);
    }
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let here = listener.local_addr()?.port();
    FORWARDS.lock().unwrap().get_or_insert_with(Default::default).insert(key, here);
    let host = host.to_string();
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let host = host.clone();
            std::thread::spawn(move || {
                let _ = carry(conn, &host, port);
            });
        }
    });
    Ok(here)
}

/// One connection to a forwarded port, carried both ways until either side ends it.
fn carry(local: std::net::TcpStream, host: &str, port: u16) -> std::io::Result<()> {
    use std::net::Shutdown;
    let r = remote(host).ok_or_else(|| std::io::Error::other(format!("Not connected to {host}.")))?;
    let mut there = r.open(serde_json::json!({ "op": "connect", "port": port }))?;
    there.set_read_timeout(Some(std::time::Duration::from_secs(10)))?;
    let (_, body) = read_frame(&mut there)?;
    there.set_read_timeout(None)?;
    let answer: serde_json::Value = serde_json::from_slice(&body).map_err(std::io::Error::other)?;
    if answer["ok"] != true {
        return Err(std::io::Error::other(answer["error"].as_str().unwrap_or("refused").to_string()));
    }
    local.set_nodelay(true)?;
    let (mut up_from, mut up_to) = (local.try_clone()?, there.try_clone()?);
    let up = std::thread::spawn(move || {
        let _ = std::io::copy(&mut up_from, &mut up_to);
        let _ = up_to.shutdown(Shutdown::Write);
    });
    let (mut down_from, mut down_to) = (there, local);
    let _ = std::io::copy(&mut down_from, &mut down_to);
    let _ = down_to.shutdown(Shutdown::Write);
    let _ = up.join();
    Ok(())
}

#[tauri::command]
pub async fn ssh_forward(host: String, port: u16) -> Result<u16, String> {
    tauri::async_runtime::spawn_blocking(move || forward(&host, port)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

/// No host is connected as the app starts: the tunnels a run before kept in hosts.json are gone,
/// and the page asks to connect again rather than calling a port nobody listens on.
pub fn forget_links(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::remove_file(dir.join("hosts.json"));
    }
}

fn record(vault: &Path, host: &str, web: u16, token: &str) {
    let file = vault.join("hosts.json");
    let mut all: serde_json::Map<String, serde_json::Value> = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    all.insert(host.to_string(), serde_json::json!({ "web": web, "token": token }));
    let part = file.with_extension("json.part");
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let written = std::fs::create_dir_all(vault)
        .and_then(|()| open.open(&part))
        .and_then(|mut f| std::io::Write::write_all(&mut f, serde_json::Value::Object(all).to_string().as_bytes()))
        .and_then(|()| std::fs::rename(&part, &file));
    if let Err(e) = written {
        eprintln!("ssh: couldn't record {host}'s tunnel in {}: {e}", file.display());
    }
}

fn connect_with(install: Option<Install>, host: &str, state: DaemonState, mcp_here: u16) -> Result<std::sync::Arc<Remote>, String> {
    let (web, pty) = (free_local_port().map_err(|e| e.to_string())?, free_local_port().map_err(|e| e.to_string())?);
    let mcp = mcp_port_there();
    let forwards = move |s: &DaemonState| (vec![Forward { here: web, there: s.web }, Forward { here: pty, there: s.pty }], vec![Forward { here: mcp_here, there: mcp }]);
    let (local, remote) = forwards(&state);
    if let Some(i) = &install {
        record(&i.vault, host, web, &state.token);
    }
    crate::mcp::forwarded_from(mcp);
    let shared = std::sync::Arc::new(std::sync::Mutex::new(state));
    let refresh: Option<Refresh> = install.map(|install| {
        let (host, shared) = (host.to_string(), shared.clone());
        Box::new(move || {
            let now = start_daemon(&install, &host).ok()?;
            record(&install.vault, &host, web, &now.token);
            let f = forwards(&now);
            *shared.lock().unwrap() = now;
            Some(f)
        }) as Refresh
    });
    let tunnel = Tunnel::following(host, local, remote, refresh);
    if !tunnel.wait_up(std::time::Duration::from_secs(30)) {
        return Err(format!("The tunnel to {host} didn't come up. Its sshd may not allow port forwarding (AllowTcpForwarding)."));
    }
    let r = std::sync::Arc::new(Remote {
        host: host.to_string(),
        web,
        pty,
        mcp,
        state: shared,
        tunnel,
        calls: std::sync::Mutex::new(None),
        seq: std::sync::atomic::AtomicU64::new(1),
    });
    REMOTES.lock().unwrap().get_or_insert_with(Default::default).insert(host.to_string(), r.clone());
    watch(std::sync::Arc::downgrade(&r));
    Ok(r)
}

/// Starts blueprintd again when it stops answering behind a tunnel that is up: ssh still listens
/// here when the server it forwards to has gone (a crash, or another app's newer one replacing it).
fn watch(remote: std::sync::Weak<Remote>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(5));
        let Some(r) = remote.upgrade() else { return };
        if r.tunnel.is_closed() {
            return;
        }
        if r.tunnel.is_up() && r.call("hello", serde_json::json!({})).is_err() {
            r.tunnel.restart();
        }
    });
}

/// A connection to `BLUEPRINT_SSH_TEST_HOST`'s blueprintd from this checkout's bundle, for tests
/// against a real host, and its tunnel to close after. The preview tools' port is `mcp_here`.
#[cfg(test)]
pub fn connect_for_test(cache: &Path, mcp_here: u16) -> (std::sync::Arc<Remote>, impl FnOnce()) {
    let host = std::env::var("BLUEPRINT_SSH_TEST_HOST").expect("BLUEPRINT_SSH_TEST_HOST");
    let install = Install::from(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("remote"), cache.to_path_buf(), cache.join("vault")).unwrap();
    let state = start_daemon(&install, &host).unwrap();
    let r = connect_with(Some(install), &host, state, mcp_here).unwrap();
    let held = r.clone();
    (r, move || held.tunnel.close())
}

/// A port on the host for this connection's reverse forward: random among the unprivileged ones
/// below Linux's and macOS's own picks, so no other connection to the host is likely to hold it.
fn mcp_port_there() -> u16 {
    let n = u64::from_str_radix(&crate::mcp::secret()[..8], 16).unwrap_or(0);
    20_000 + (n % 12_000) as u16
}

/// Every host's tunnel ended, as Blueprint quits: an ssh left running would hold the host's ports.
pub fn disconnect_all() {
    let all = REMOTES.lock().unwrap().take().unwrap_or_default();
    for r in all.values() {
        r.tunnel.close();
    }
}

pub fn remote(host: &str) -> Option<std::sync::Arc<Remote>> {
    REMOTES.lock().unwrap().as_ref()?.get(host).cloned()
}

pub fn write_frame(w: &mut impl std::io::Write, kind: u8, body: &[u8]) -> std::io::Result<()> {
    let mut head = [0u8; 5];
    head[0] = kind;
    head[1..].copy_from_slice(&(body.len() as u32).to_be_bytes());
    w.write_all(&head)?;
    w.write_all(body)?;
    w.flush()
}

pub fn read_frame(r: &mut impl std::io::Read) -> std::io::Result<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head)?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    Ok((head[0], body))
}

impl Remote {
    pub fn token(&self) -> String {
        self.state.lock().unwrap().token.clone()
    }

    pub fn is_up(&self) -> bool {
        self.tunnel.is_up()
    }

    /// The tunnel dropped and opened again, as a network change would.
    #[cfg(test)]
    pub fn restart_tunnel(&self) {
        self.tunnel.restart();
    }

    /// The port on the host that reaches this app's preview tools (mcp.rs).
    pub fn mcp(&self) -> u16 {
        self.mcp
    }

    /// A new connection to blueprintd's pty port, its first frame sent.
    pub fn open(&self, first: serde_json::Value) -> std::io::Result<std::net::TcpStream> {
        let mut first = first;
        first["token"] = self.token().into();
        let mut s = std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], self.pty).into(), std::time::Duration::from_secs(5))?;
        s.set_nodelay(true)?;
        write_frame(&mut s, 1, first.to_string().as_bytes())?;
        Ok(s)
    }

    /// One request to blueprintd, on the connection kept for them, opened again if it broke.
    pub fn call(&self, function: &str, args: serde_json::Value) -> Result<serde_json::Value, String> {
        let mut held = self.calls.lock().unwrap();
        for attempt in 0..2 {
            let seq = self.seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let request = serde_json::json!({ "op": "call", "fn": function, "args": args, "seq": seq });
            let result = (|| -> std::io::Result<serde_json::Value> {
                match held.as_mut() {
                    Some(s) => {
                        let mut r = request.clone();
                        r["token"] = serde_json::Value::Null;
                        write_frame(s, 1, r.to_string().as_bytes())?;
                    }
                    None => {
                        let s = self.open(request.clone())?;
                        s.set_read_timeout(Some(std::time::Duration::from_secs(40)))?;
                        *held = Some(s);
                    }
                }
                let s = held.as_mut().ok_or_else(|| std::io::Error::other("no connection"))?;
                let (_, body) = read_frame(s)?;
                serde_json::from_slice(&body).map_err(std::io::Error::other)
            })();
            match result {
                Ok(v) => {
                    if let Some(e) = v.get("error").and_then(|e| e.as_str()) {
                        return Err(e.to_string());
                    }
                    return Ok(v.get("value").cloned().unwrap_or_default());
                }
                Err(e) => {
                    *held = None;
                    if attempt == 1 {
                        return Err(format!("{} is unreachable: {e}", self.host));
                    }
                }
            }
        }
        unreachable!()
    }
}

/// What the page needs to reach a host's server: its tunnel's local port and the pairing token.
#[derive(serde::Serialize)]
pub struct Connected {
    web: u16,
    token: String,
    home: String,
}

#[tauri::command]
pub async fn ssh_connect(app: tauri::AppHandle, host: String) -> Result<Connected, String> {
    let install = Install::of(&app)?;
    let r = tauri::async_runtime::spawn_blocking(move || connect(&install, &host)).await.map_err(|e| e.to_string())??;
    let hello = {
        let r = r.clone();
        tauri::async_runtime::spawn_blocking(move || r.call("hello", serde_json::json!({}))).await.map_err(|e| e.to_string())??
    };
    Ok(Connected { web: r.web, token: r.token(), home: hello["home"].as_str().unwrap_or("").to_string() })
}

/// The folders in `path` on `host`, for choosing a checkout there.
#[tauri::command]
pub async fn ssh_dirs(app: tauri::AppHandle, host: String, path: String) -> Result<serde_json::Value, String> {
    let install = Install::of(&app)?;
    tauri::async_runtime::spawn_blocking(move || connect(&install, &host)?.call("dirs", serde_json::json!({ "path": path })))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn ssh_status(host: String) -> &'static str {
    match remote(&host) {
        Some(r) if r.is_up() => "connected",
        Some(_) => "reconnecting",
        None => "disconnected",
    }
}

/// What a host is, for the picker to show before a folder is chosen on it.
#[derive(serde::Serialize)]
pub struct Reached {
    system: String,
    home: String,
}

#[tauri::command]
pub fn ssh_hosts() -> Vec<String> {
    hosts()
}

/// Connects to `host` once: proof it is reachable without a question asked.
#[tauri::command]
pub async fn ssh_test(host: String) -> Result<Reached, String> {
    let out = run(&host, "uname -sm; printf '%s\\n' \"$HOME\"")?;
    let mut lines = out.lines();
    Ok(Reached {
        system: lines.next().unwrap_or("").trim().to_string(),
        home: lines.next().unwrap_or("").trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_names_its_hosts_and_those_it_includes_but_no_patterns() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("conf.d")).unwrap();
        std::fs::write(
            dir.path().join("config"),
            "# mine\nHost vm work-vm\n  HostName 10.0.0.2\nHost *.corp !x bastion\nInclude conf.d/*.conf\nHost=vm\nMatch host foo\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("conf.d/a.conf"), "Host gpu\n").unwrap();
        std::fs::write(dir.path().join("conf.d/b.txt"), "Host skipped\n").unwrap();
        let mut out = Vec::new();
        read_config(&dir.path().join("config"), dir.path(), &mut out, 0);
        assert_eq!(out, ["vm", "work-vm", "bastion", "gpu"]);
    }

    /// Against a real host: `BLUEPRINT_SSH_TEST_HOST=<alias> cargo test ssh -- --ignored`.
    #[test]
    #[ignore]
    fn a_host_in_the_config_is_reached_and_runs_a_script() {
        let host = std::env::var("BLUEPRINT_SSH_TEST_HOST").expect("BLUEPRINT_SSH_TEST_HOST");
        assert!(hosts().contains(&host));
        let out = run(&host, "echo \"it's $((40 + 2))\"").unwrap();
        assert_eq!(out.trim(), "it's 42");
        let reached = tauri::async_runtime::block_on(ssh_test(host)).unwrap();
        assert!(reached.system.starts_with("Linux"), "{}", reached.system);
        assert!(run("blueprint-no-such-host.invalid", "true").unwrap_err().starts_with("ssh couldn't connect"));
    }

    /// Against a real host, as above, with sshd itself as the port reached there.
    #[test]
    #[ignore]
    fn a_tunnel_carries_both_ways_and_comes_back_after_it_ends() {
        use std::io::{Read, Write};
        let host = std::env::var("BLUEPRINT_SSH_TEST_HOST").expect("BLUEPRINT_SSH_TEST_HOST");
        let sshd: u16 = run(&host, "printf %s \"${SSH_CONNECTION##* }\"").unwrap().trim().parse().unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mine = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                let _ = s.write_all(b"hello from here\n");
            }
        });
        let there = 40000 + (std::process::id() % 20000) as u16;
        let local = free_local_port().unwrap();
        let tunnel = Tunnel::following(&host, vec![Forward { here: local, there: sshd }], vec![Forward { here: mine, there }], None);
        assert!(tunnel.wait_up(std::time::Duration::from_secs(20)), "never up");
        let mut banner = [0u8; 4];
        std::net::TcpStream::connect(("127.0.0.1", local)).unwrap().read_exact(&mut banner).unwrap();
        assert_eq!(&banner, b"SSH-");
        let heard = run(&host, &format!("bash -c 'exec 3<>/dev/tcp/127.0.0.1/{there}; head -n1 <&3'")).unwrap();
        assert_eq!(heard.trim(), "hello from here");
        tunnel.restart();
        std::thread::sleep(std::time::Duration::from_millis(600));
        assert!(tunnel.wait_up(std::time::Duration::from_secs(20)), "never back up");
        drop(tunnel);
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(std::net::TcpStream::connect(("127.0.0.1", local)).is_err(), "still forwarding after drop");
    }

    /// Against a real host, as above: installs blueprintd from app/remote (scripts/remote/bundle.mjs),
    /// and runs a terminal there with the user's login environment.
    #[test]
    #[ignore]
    fn blueprintd_installs_starts_and_runs_terminals_in_the_login_env() {
        let host = std::env::var("BLUEPRINT_SSH_TEST_HOST").expect("BLUEPRINT_SSH_TEST_HOST");
        let cache = tempfile::tempdir().unwrap();
        let install = Install::from(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("remote"), cache.path().to_path_buf(), cache.path().join("vault")).unwrap();
        let state = start_daemon(&install, &host).unwrap();
        let again = start_daemon(&install, &host).unwrap();
        assert_eq!(state.token, again.token, "a running blueprintd is used as it is");
        let mcp = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let r = connect_with(Some(install.clone()), &host, state, mcp.local_addr().unwrap().port()).unwrap();
        let recorded = std::fs::read_to_string(cache.path().join("vault").join("hosts.json")).unwrap();
        assert!(recorded.contains(&r.token()), "{recorded}");
        let hello = r.call("hello", serde_json::json!({})).unwrap();
        assert_eq!(hello["version"].as_str(), Some(install.version.as_str()));
        let ran = r.call("run", serde_json::json!({ "script": "echo $CLAUDE_CODE_USE_BEDROCK" })).unwrap();
        assert_eq!(ran["stdout"].as_str().map(str::trim), Some("1"), "{ran}");
        let mut s = r
            .open(serde_json::json!({ "op": "spawn", "argv": ["sh", "-c", "echo bedrock=$CLAUDE_CODE_USE_BEDROCK tab=$BLUEPRINT_TAB; stty size"], "env": { "BLUEPRINT_TAB": "7" }, "cols": 101, "rows": 33 }))
            .unwrap();
        let mut seen = Vec::new();
        let exit = loop {
            let (kind, body) = read_frame(&mut s).unwrap();
            if kind == 2 {
                seen.extend(body);
                continue;
            }
            let m: serde_json::Value = serde_json::from_slice(&body).unwrap();
            if let Some(code) = m.get("exit") {
                break code.as_i64();
            }
        };
        let text = String::from_utf8_lossy(&seen);
        assert!(text.contains("bedrock=1 tab=7"), "{text}");
        assert!(text.contains("33 101"), "{text}");
        assert_eq!(exit, Some(0));
        let before = r.token();
        run(&host, r#"kill $(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' ~/.blueprint-remote/run/state.json)"#).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while r.token() == before && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        assert_ne!(r.token(), before, "a blueprintd that stopped is started again, and paired anew");
        assert!(r.tunnel.wait_up(std::time::Duration::from_secs(30)), "never back after blueprintd started again");
        assert_eq!(r.call("hello", serde_json::json!({})).unwrap()["version"].as_str(), Some(install.version.as_str()));
        r.tunnel.close();
    }

    #[test]
    fn a_star_matches_any_run_of_characters() {
        assert!(matches("*.conf", "a.conf"));
        assert!(matches("a*b*c", "aXXbYYc"));
        assert!(!matches("*.conf", "a.txt"));
        assert!(!matches("ab*ba", "aba"));
    }
}
