//! Workspace tabs on an SSH host. The shell runs in blueprintd there
//! (scripts/remote/blueprintd.ts), in the host user's login environment, so what
//! it starts (Claude Code among it) is the host's own, set up as their own
//! terminal there has it. The pty outlives the connection: a tab whose tunnel
//! drops attaches again when it is back, and draws its scrollback afresh.
//!
//! A tab's queue and the files its hooks write beside it are on the host. The
//! app reads them as claude.rs reads a local tab's, from a copy taken on each
//! poll, and takes back on the host what the read took here.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::claude::{self, HostTab};
use crate::ssh::{read_frame, write_frame, Remote};

pub struct RemoteTab {
    remote: Arc<Remote>,
    /// blueprintd's name for the terminal.
    term: String,
    /// The tab's queue, on the host.
    queue: String,
    /// The copy of the host's files that claude.rs reads.
    shadow: PathBuf,
    /// The connection the tab's input goes down; none while it is away.
    conn: Arc<Mutex<Option<TcpStream>>>,
    ended: Arc<AtomicBool>,
}

pub type Tabs = Arc<Mutex<HashMap<u32, Arc<RemoteTab>>>>;

/// Where a tab's output goes, as pty.rs sends a local tab's: false once nobody is listening.
pub type Sink = Box<dyn Fn(InvokeResponseBody) -> bool + Send>;

pub fn sink(channel: Channel<InvokeResponseBody>) -> Sink {
    Box::new(move |body| channel.send(body).is_ok())
}

/// This run of the app, among others that use the same host.
fn run() -> &'static str {
    static RUN: OnceLock<String> = OnceLock::new();
    RUN.get_or_init(|| crate::mcp::secret()[..12].to_string())
}

/// Starts a shell in `cwd` on `remote`'s host for tab `id`, and streams it to `on_data` as pty.rs
/// does a local one. Returns the shell's name.
#[allow(clippy::too_many_arguments)]
pub fn spawn(
    remote: Arc<Remote>,
    id: u32,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    outline: Option<&str>,
    on_data: Sink,
    tabs: Tabs,
) -> Result<String, String> {
    let hello = remote.call("hello", json!({}))?;
    let home = hello["home"].as_str().ok_or("The host did not say where home is.")?;
    let shell = hello["shell"].as_str().unwrap_or("/bin/sh");
    let base = format!("{home}/.blueprint-remote");
    let (bin, zdotdir) = (format!("{base}/bin"), format!("{base}/zsh"));
    let queue = format!("{base}/tabs/context-{}-{id}.md", run());
    let at = HostTab { queue: &queue, bin: &bin, zdotdir: &zdotdir, mcp: Some(remote.mcp()) };
    let (env, outline_files) = claude::host_tab(&at, outline, id);
    let files: Vec<Value> = claude::host_scripts(&at)
        .into_iter()
        .chain(outline_files)
        .map(|f| json!({ "path": f.path, "text": f.text, "mode": f.mode }))
        .collect();
    remote.call("install", json!({ "files": files }))?;
    let env: serde_json::Map<String, Value> = env.into_iter().map(|(k, v)| (k, Value::from(v))).collect();
    let mut s = remote
        .open(json!({ "op": "spawn", "env": env, "cwd": cwd, "cols": cols.max(1), "rows": rows.max(1) }))
        .map_err(|e| format!("{} is unreachable: {e}", remote.host))?;
    let term = first(&mut s)??;
    let tab = Arc::new(RemoteTab {
        remote,
        term,
        queue,
        shadow: claude::queue(id),
        conn: Arc::new(Mutex::new(Some(s.try_clone().map_err(|e| e.to_string())?))),
        ended: Arc::new(AtomicBool::new(false)),
    });
    tabs.lock().unwrap().insert(id, tab.clone());
    follow(tab, id, s, on_data, tabs);
    Ok(shell.rsplit('/').next().unwrap_or(shell).to_string())
}

/// blueprintd's answer to a spawn or an attach: the terminal's name, or why there is none.
fn first(s: &mut TcpStream) -> Result<Result<String, String>, String> {
    s.set_read_timeout(Some(Duration::from_secs(20))).map_err(|e| e.to_string())?;
    let (kind, body) = read_frame(s).map_err(|e| e.to_string())?;
    s.set_read_timeout(None).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_slice(&body).unwrap_or_default();
    Ok(match (kind, v["id"].as_str(), v["error"].as_str()) {
        (1, Some(id), _) => Ok(id.to_string()),
        (_, _, Some(e)) => Err(e.to_string()),
        _ => Err("The host's Blueprint answered something else.".into()),
    })
}

enum Event {
    Data(Vec<u8>),
    Exit(i64),
}

/// Reads the tab's output until its shell exits, attaching again whenever the connection drops.
fn follow(tab: Arc<RemoteTab>, id: u32, mut s: TcpStream, on_data: Sink, tabs: Tabs) {
    let (tx, rx) = mpsc::channel::<Event>();
    let reader = tab.clone();
    std::thread::spawn(move || {
        let code = loop {
            match read_frame(&mut s) {
                Ok((2, body)) => {
                    if tx.send(Event::Data(body)).is_err() {
                        return;
                    }
                }
                Ok((_, body)) => {
                    let v: Value = serde_json::from_slice(&body).unwrap_or_default();
                    if let Some(code) = v["exit"].as_i64() {
                        break code;
                    }
                    if let Some(e) = v["error"].as_str() {
                        let _ = tx.send(Event::Data(format!("\r\n{e}\r\n").into_bytes()));
                        break 1;
                    }
                }
                Err(_) => {
                    *reader.conn.lock().unwrap() = None;
                    match reattach(&reader) {
                        Some(Ok(again)) => {
                            // The scrollback comes again, whole: the screen starts over for it.
                            let _ = tx.send(Event::Data(b"\x1bc".to_vec()));
                            s = again;
                        }
                        Some(Err(e)) => {
                            let _ = tx.send(Event::Data(format!("\r\n{e}\r\n").into_bytes()));
                            break 1;
                        }
                        None => return,
                    }
                }
            }
        };
        let _ = tx.send(Event::Exit(code));
    });
    std::thread::spawn(move || {
        let mut code = 0;
        'out: while let Ok(event) = rx.recv() {
            let mut chunk = match event {
                Event::Data(d) => d,
                Event::Exit(c) => {
                    code = c;
                    break;
                }
            };
            while let Ok(more) = rx.try_recv() {
                match more {
                    Event::Data(d) => chunk.extend_from_slice(&d),
                    Event::Exit(c) => {
                        code = c;
                        on_data(InvokeResponseBody::Raw(chunk));
                        break 'out;
                    }
                }
            }
            if !on_data(InvokeResponseBody::Raw(chunk)) {
                break;
            }
        }
        // Gone from the map already if it was killed from the UI.
        if let Some(t) = tabs.lock().unwrap().remove(&id) {
            t.ended.store(true, Ordering::Relaxed);
            t.forget();
        }
        on_data(InvokeResponseBody::Json(format!(r#"{{"exit":{code}}}"#)));
    });
}

/// The tab's terminal again, once the host is back: none if the tab ended meanwhile.
fn reattach(tab: &RemoteTab) -> Option<Result<TcpStream, String>> {
    loop {
        if tab.ended.load(Ordering::Relaxed) {
            return None;
        }
        if tab.remote.is_up() {
            if let Ok(mut s) = tab.remote.open(json!({ "op": "attach", "id": tab.term })) {
                match first(&mut s) {
                    Ok(Ok(_)) => {
                        let Ok(writer) = s.try_clone() else { continue };
                        *tab.conn.lock().unwrap() = Some(writer);
                        return Some(Ok(s));
                    }
                    Ok(Err(e)) => return Some(Err(e)),
                    Err(_) => {}
                }
            }
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

impl RemoteTab {
    fn send(&self, kind: u8, body: &[u8]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let s = conn.as_mut().ok_or_else(|| format!("Reconnecting to {}…", self.remote.host))?;
        write_frame(s, kind, body).map_err(|e| e.to_string())
    }

    pub fn write(&self, data: &str) -> Result<(), String> {
        self.send(2, data.as_bytes())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        self.send(1, json!({ "resize": [cols.max(1), rows.max(1)] }).to_string().as_bytes())
    }

    /// Ends the shell and what it started; blocks on the host, so never on the main thread.
    pub fn end(&self) {
        self.ended.store(true, Ordering::Relaxed);
        let _ = self.send(1, br#"{"kill":true}"#);
        if let Some(s) = self.conn.lock().unwrap().take() {
            let _ = s.shutdown(Shutdown::Both);
        }
        self.forget();
    }

    fn forget(&self) {
        let _ = self.remote.call("forget", json!({ "queue": self.queue }));
        claude::forget(&self.shadow);
    }

    /// `read` on a copy of the tab's files and whether a program is in front of its shell. What it
    /// took from the copy is taken on the host too, unless a hook wrote to it since.
    pub fn state<T>(&self, read: impl FnOnce(&Path, bool) -> T) -> Result<T, String> {
        let snap = self.remote.call("snapshot", json!({ "queue": self.queue, "term": self.term }))?;
        let files: HashMap<String, String> = serde_json::from_value(snap["files"].clone()).unwrap_or_default();
        claude::forget(&self.shadow);
        let dir = self.shadow.parent().ok_or("no shadow folder")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let name = self.shadow.to_string_lossy().into_owned();
        for (suffix, text) in &files {
            std::fs::write(format!("{name}{suffix}"), text).map_err(|e| e.to_string())?;
        }
        let out = read(&self.shadow, snap["busy"].as_bool().unwrap_or(false));
        let taken: serde_json::Map<String, Value> = files
            .into_iter()
            .filter(|(suffix, _)| !Path::new(&format!("{name}{suffix}")).exists())
            .map(|(suffix, text)| (format!("{}{suffix}", self.queue), Value::from(text)))
            .collect();
        if !taken.is_empty() {
            self.remote.call("take", json!({ "files": taken }))?;
        }
        Ok(out)
    }

    /// Adds one block to the queue, as claude::append does.
    pub fn append(&self, text: &str) -> Result<(), String> {
        self.put(&self.queue, format!("{}\n\n", text.trim_end()), true).map(drop)
    }

    /// Where the user is, as claude::place keeps it.
    pub fn place(&self, text: &str) -> Result<(), String> {
        self.remote
            .call("write", json!({ "path": format!("{}.where", self.queue), "text": format!("{}\n", text.trim_end()), "atomic": true }))
            .map(drop)
    }

    /// Replaces what is still waiting, as claude::replace does. Empty clears it.
    pub fn replace(&self, text: &str) -> Result<(), String> {
        if text.trim().is_empty() {
            return self.remote.call("remove", json!({ "paths": [self.queue] })).map(drop);
        }
        self.put(&self.queue, format!("{}\n\n", text.trim_end()), false).map(drop)
    }

    pub fn pending(&self) -> Result<bool, String> {
        let v = self.remote.call("read", json!({ "path": self.queue }))?;
        Ok(v.as_str().is_some_and(|t| !t.is_empty()))
    }

    fn put(&self, path: &str, text: String, append: bool) -> Result<Value, String> {
        self.remote.call("write", json!({ "path": path, "text": text, "append": append }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait_for(seen: &Arc<Mutex<Vec<u8>>>, text: &str) -> String {
        for _ in 0..200 {
            let now = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
            if now.contains(text) {
                return now;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("never saw {text:?} in {:?}", String::from_utf8_lossy(&seen.lock().unwrap()));
    }

    /// Against a real host: `BLUEPRINT_SSH_TEST_HOST=<alias> cargo test remote_pty -- --ignored`.
    #[test]
    #[ignore]
    fn a_tab_on_a_host_runs_its_login_env_with_the_launchers_and_comes_back_after_a_drop() {
        let cache = tempfile::tempdir().unwrap();
        let mcp = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let (remote, close) = crate::ssh::connect_for_test(cache.path(), mcp.local_addr().unwrap().port());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let exit = Arc::new(Mutex::new(None));
        let (s, e) = (seen.clone(), exit.clone());
        let sink: Sink = Box::new(move |body| {
            match body {
                InvokeResponseBody::Raw(b) => s.lock().unwrap().extend(b),
                InvokeResponseBody::Json(j) => *e.lock().unwrap() = Some(j),
            }
            true
        });
        let tabs: Tabs = Default::default();
        let id = 9001;
        let shell = spawn(remote.clone(), id, 100, 30, Some("~/nowhere".into()), Some("- Sign up"), sink, tabs.clone()).unwrap();
        assert!(!shell.is_empty());
        let tab = tabs.lock().unwrap().get(&id).cloned().unwrap();
        tab.write("echo bedrock=$CLAUDE_CODE_USE_BEDROCK; command -v blueprint-show; blueprint-list | head -n 1; blueprint-show section 'Sign up'\r").unwrap();
        let out = wait_for(&seen, "Showing \"Sign up\"");
        assert!(out.contains("bedrock=1"), "{out}");
        assert!(out.contains("/.blueprint-remote/bin/blueprint-show"), "{out}");
        tab.append("A picked section").unwrap();
        assert!(tab.pending().unwrap());
        tab.replace("").unwrap();
        assert!(!tab.pending().unwrap());
        let acts = tab.state(|q, _| claude::take_acts(q)).unwrap();
        assert_eq!(acts, vec![claude::Act::Section { section: "Sign up".into() }]);
        assert!(tab.state(|q, _| claude::take_acts(q)).unwrap().is_empty(), "an act is taken once, on the host too");
        tab.write("sleep 30\r").unwrap();
        std::thread::sleep(Duration::from_millis(800));
        assert!(tab.state(|_, busy| busy).unwrap(), "a program in front shows busy");
        tab.write("\x03").unwrap();
        wait_for(&seen, "^C");

        remote.restart_tunnel();
        wait_for(&seen, "\x1bc");
        tab.write("echo back=$((40+2))\r").unwrap();
        wait_for(&seen, "back=42");
        assert!(exit.lock().unwrap().is_none(), "the tab lived through the drop");

        tab.write("exit\r").unwrap();
        for _ in 0..100 {
            if exit.lock().unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(exit.lock().unwrap().as_deref(), Some(r#"{"exit":0}"#));
        assert!(tabs.lock().unwrap().is_empty());
        let left = remote.call("snapshot", json!({ "queue": tab.queue, "term": tab.term })).unwrap();
        assert_eq!(left["files"], json!({}), "the tab's files go with it");
        close();
    }
}
