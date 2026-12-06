//! The preview: the project's running web app, in a workspace tab
//! (components/preview/preview.tsx). The page is not framed from its dev server
//! directly. It is framed through a small proxy on its own port here, which
//! passes every request on and adds one script to each HTML page: the agent
//! (agent.js), which lets the app, and Claude through it (mcp.rs), read the
//! page and click, type and scroll in it. A page from another origin cannot be
//! reached into from the window around it any other way.
//!
//! The proxy is plain HTTP/1.1 over std, one request per connection: every
//! response says `Connection: close`, so nothing here has to follow a
//! keep-alive stream, and anything it does not change is copied through byte
//! for byte. A WebSocket (the dev server's hot reload) is tunnelled as it is.
//! The frame is served from `localhost` like the app itself, so the two are
//! the same site and the page keeps its cookies.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

const AGENT: &str = include_str!("agent.js");

/// Where a preview's requests go: the dev server's host and port.
#[derive(Clone)]
struct Upstream {
    host: String,
    port: u16,
}

impl Upstream {
    /// `http://localhost:5173/x`, `localhost:5173`, `0.0.0.0:3000`. A server
    /// that says it listens everywhere is reached on the loopback.
    fn parse(target: &str) -> Option<Self> {
        let rest = target.trim().trim_start_matches("http://");
        let authority = rest.split(['/', '?', '#']).next()?;
        let (host, port) = match authority.strip_prefix('[') {
            Some(v6) => {
                let (h, p) = v6.split_once("]:")?;
                (h.to_string(), p)
            }
            None => {
                let (h, p) = authority.rsplit_once(':')?;
                (h.to_string(), p)
            }
        };
        let host = if host == "0.0.0.0" || host == "::" { "127.0.0.1".into() } else { host };
        Some(Self { host, port: port.parse().ok()? })
    }

    fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    fn origin(&self) -> String {
        format!("http://{}", self.authority())
    }
}

struct Proxy {
    port: u16,
    upstream: Arc<Mutex<Upstream>>,
    closed: Arc<AtomicBool>,
    /// The SSH host of the project it shows (ssh.rs): its page reaches that host's servers and nothing else.
    host: Option<String>,
}

#[derive(Default)]
pub struct Previews {
    next: AtomicU32,
    open: Mutex<HashMap<u32, Proxy>>,
}

impl Previews {
    /// Whether `port` here is a preview of a project on the SSH host `host`.
    pub fn shows(&self, host: &str, port: u16) -> bool {
        self.open.lock().unwrap().values().any(|p| p.port == port && p.host.as_deref() == Some(host))
    }

    pub fn close_all(&self) {
        for (_, p) in self.open.lock().unwrap().drain() {
            stop(&p);
        }
    }
}

fn stop(p: &Proxy) {
    p.closed.store(true, Ordering::Relaxed);
    // The accept loops are blocked; one connection each wakes it to see the flag.
    let _ = TcpStream::connect(("127.0.0.1", p.port));
    let _ = TcpStream::connect(("::1", p.port));
}

#[derive(serde::Serialize)]
pub struct Opened {
    id: u32,
    /// The proxy's port: the frame loads `http://localhost:{port}`.
    port: u16,
}

/// The server at `target`, for a project on `host` if it is on one: there, only a port forwarded to that host's own (ssh.rs).
fn upstream(target: &str, host: Option<&str>) -> Result<Upstream, String> {
    let to = Upstream::parse(target).ok_or_else(|| format!("Not an address the preview can open: {target}"))?;
    match host {
        Some(h) if !(loopback(&to.host) && crate::ssh::forwarded(h, to.port)) => {
            Err(format!("The preview of a project on {h} opens only {h}'s own servers, not {target}"))
        }
        _ => Ok(to),
    }
}

/// What a page from an SSH host may load: from its own preview and nothing else,
/// so nothing it runs reaches the web from this computer.
fn confined(port: u16) -> String {
    format!(
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ws://localhost:{port} ws://127.0.0.1:{port}; form-action 'self'; base-uri 'self'"
    )
}

/// A proxy in front of `target`, on a port of its own. With `host`, the project is on that SSH host.
#[tauri::command]
pub fn preview_open(target: String, host: Option<String>, previews: tauri::State<Previews>) -> Result<Opened, String> {
    let upstream = upstream(&target, host.as_deref())?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    // `localhost` may be looked up as ::1 first; the same port there too, if it is free.
    let v6 = TcpListener::bind(("::1", port)).ok();
    let upstream = Arc::new(Mutex::new(upstream));
    let closed = Arc::new(AtomicBool::new(false));
    let fence = host.is_some();
    for l in std::iter::once(listener).chain(v6) {
        let (upstream, closed) = (upstream.clone(), closed.clone());
        std::thread::spawn(move || {
            for conn in l.incoming() {
                if closed.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(conn) = conn else { continue };
                let to = upstream.lock().unwrap().clone();
                std::thread::spawn(move || {
                    let _ = serve(conn, &to, port, fence);
                });
            }
        });
    }
    let id = previews.next.fetch_add(1, Ordering::Relaxed) + 1;
    previews.open.lock().unwrap().insert(id, Proxy { port, upstream, closed, host });
    Ok(Opened { id, port })
}

/// Points a preview at another server, keeping its port: the frame's origin,
/// and so the page's storage, stay the same when a dev server restarts elsewhere.
#[tauri::command]
pub fn preview_target(id: u32, target: String, previews: tauri::State<Previews>) -> Result<(), String> {
    let open = previews.open.lock().unwrap();
    let p = open.get(&id).ok_or("no such preview")?;
    *p.upstream.lock().unwrap() = upstream(&target, p.host.as_deref())?;
    Ok(())
}

#[tauri::command]
pub fn preview_close(id: u32, previews: tauri::State<Previews>) {
    if let Some(p) = previews.open.lock().unwrap().remove(&id) {
        stop(&p);
    }
}

/// The page in the user's own browser, from the preview's toolbar.
#[tauri::command]
pub fn preview_external(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only a web address opens in the browser.".into());
    }
    let mut opener = if cfg!(windows) {
        let mut c = crate::proc::command("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        crate::proc::command(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
    };
    opener.arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// The folder the program serving `port` on this machine runs in, by `lsof`:
/// a dev server whose port is taken shows what holds it only when that is
/// the same project's (components/agent/workspace.tsx). None when nothing
/// serves the port; "?" when something does and its folder cannot be told
/// (always on Windows), which counts as another project's.
#[tauri::command]
pub fn port_owner(port: u16) -> Option<String> {
    const UNKNOWN: &str = "?";
    if cfg!(windows) {
        let o = crate::proc::command("netstat").args(["-ano", "-p", "TCP"]).output().ok();
        let Some(o) = o else { return Some(UNKNOWN.into()) };
        let suffix = format!(":{port}");
        let listening = String::from_utf8_lossy(&o.stdout).lines().any(|l| {
            let c: Vec<&str> = l.split_whitespace().collect();
            c.len() >= 4 && c[3].eq_ignore_ascii_case("LISTENING") && c[1].ends_with(&suffix)
        });
        return listening.then(|| UNKNOWN.into());
    }
    let out = |args: &[&str]| -> Option<Option<String>> {
        let o = crate::proc::command("lsof").args(args).output().ok()?;
        Some(Some(String::from_utf8_lossy(&o.stdout).into_owned()))
    };
    let Some(listing) = out(&["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-t"]) else { return Some(UNKNOWN.into()) };
    let pid = listing?.lines().next()?.trim().to_string();
    let cwd = out(&["-a", "-p", &pid, "-d", "cwd", "-Fn"]).flatten()?;
    Some(cwd.lines().find_map(|l| l.strip_prefix('n').map(str::to_string)).unwrap_or_else(|| UNKNOWN.into()))
}

/// Whether nothing on this machine serves `port`, on either loopback address
/// (a machine without IPv6 has no second address to be taken).
#[tauri::command]
pub async fn port_free(port: u16, host: Option<String>) -> bool {
    if let Some(host) = host {
        return on_host(host, move |r| r.call("portFree", serde_json::json!({ "port": port }))).await.ok().and_then(|v| v.as_bool()).unwrap_or(true);
    }
    free_here(port)
}

/// A call to `host`'s blueprintd, off the main thread.
async fn on_host<T: Send + 'static>(host: String, f: impl FnOnce(&crate::ssh::Remote) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let remote = crate::ssh::remote(&host).ok_or_else(|| format!("Not connected to {host}."))?;
    tauri::async_runtime::spawn_blocking(move || f(&remote)).await.map_err(|e| e.to_string())?
}

fn free_here(port: u16) -> bool {
    let free = |host: &str| match TcpListener::bind((host, port)) {
        Ok(_) => true,
        Err(e) => e.kind() != std::io::ErrorKind::AddrInUse && e.kind() != std::io::ErrorKind::PermissionDenied,
    };
    free("127.0.0.1") && free("::1")
}

/// A port nothing on this machine (or on `host`) is serving, for a dev server whose own is taken.
#[tauri::command]
pub async fn free_port(host: Option<String>) -> Result<u16, String> {
    if let Some(host) = host {
        let port = on_host(host, |r| r.call("freePort", serde_json::json!({}))).await?;
        return port.as_u64().and_then(|p| u16::try_from(p).ok()).ok_or_else(|| "The host gave no port.".into());
    }
    Ok(TcpListener::bind(("127.0.0.1", 0)).and_then(|l| l.local_addr()).map_err(|e| e.to_string())?.port())
}

/* ── HTTP, as little of it as a proxy needs ───────────────────── */

pub(crate) struct Head {
    /// The request or status line.
    pub line: String,
    pub headers: Vec<(String, String)>,
}

impl Head {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    fn has_token(&self, name: &str, token: &str) -> bool {
        self.get(name).is_some_and(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case(token)))
    }
}

/// A message's head: its first line and headers, up to the blank line.
pub(crate) fn read_head(r: &mut impl BufRead) -> std::io::Result<Head> {
    let mut line = String::new();
    if r.read_line(&mut line)? == 0 {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    let mut headers = Vec::new();
    let mut size = line.len();
    loop {
        let mut h = String::new();
        if r.read_line(&mut h)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        size += h.len();
        if size > 64 * 1024 {
            return Err(std::io::Error::other("head too large"));
        }
        let h = h.trim_end_matches(['\r', '\n']);
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    Ok(Head { line: line.trim_end().to_string(), headers })
}

/// A body as its head frames it: chunked, a length, or (`to_eof`) the rest of
/// the stream, which is how a response with neither ends.
pub(crate) fn read_body(r: &mut impl BufRead, head: &Head, to_eof: bool) -> std::io::Result<Vec<u8>> {
    let mut body = Vec::new();
    let framed = head.has_token("transfer-encoding", "chunked") || head.get("content-length").is_some_and(|v| v.parse::<usize>().is_ok());
    if framed || to_eof {
        stream_body(r, head, &mut |b| {
            body.extend_from_slice(b);
            Ok(())
        })?;
    }
    Ok(body)
}

/// A body as its head frames it (chunked, a length, or the rest of the stream),
/// handed to `each` piece by piece as it arrives rather than once it has all come.
fn stream_body(r: &mut impl BufRead, head: &Head, each: &mut impl FnMut(&[u8]) -> std::io::Result<()>) -> std::io::Result<()> {
    if head.has_token("transfer-encoding", "chunked") {
        loop {
            let mut size = String::new();
            r.read_line(&mut size)?;
            let n = usize::from_str_radix(size.trim().split(';').next().unwrap_or(""), 16)
                .map_err(|_| std::io::Error::other("bad chunk"))?;
            if n == 0 {
                // Trailers, then the blank line.
                loop {
                    let mut t = String::new();
                    if r.read_line(&mut t)? == 0 || t.trim().is_empty() {
                        break;
                    }
                }
                return Ok(());
            }
            copy_out(r, Some(n), each)?;
            let mut crlf = [0u8; 2];
            r.read_exact(&mut crlf)?;
        }
    }
    copy_out(r, head.get("content-length").and_then(|v| v.parse::<usize>().ok()), each)
}

/// `left` bytes of `r` (all of it, when None) to `each`, a read at a time.
fn copy_out(r: &mut impl Read, mut left: Option<usize>, each: &mut impl FnMut(&[u8]) -> std::io::Result<()>) -> std::io::Result<()> {
    let mut buf = [0u8; 16 * 1024];
    loop {
        let want = left.map_or(buf.len(), |n| n.min(buf.len()));
        if want == 0 {
            return Ok(());
        }
        let n = r.read(&mut buf[..want])?;
        if n == 0 {
            return if left.is_some() { Err(std::io::ErrorKind::UnexpectedEof.into()) } else { Ok(()) };
        }
        each(&buf[..n])?;
        if let Some(l) = left.as_mut() {
            *l -= n;
        }
    }
}

pub(crate) fn respond(w: &mut impl Write, status: &str, kind: &str, body: &[u8], extra: &[(&str, &str)]) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (k, v) in extra {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    w.write_all(head.as_bytes())?;
    w.write_all(body)?;
    w.flush()
}

/// Headers that belong to one hop, not to the message: each side of the proxy
/// sets its own.
fn hop(name: &str) -> bool {
    ["connection", "keep-alive", "proxy-connection", "te", "trailer", "upgrade", "transfer-encoding"]
        .iter()
        .any(|h| name.eq_ignore_ascii_case(h))
}

fn write_head(w: &mut impl Write, line: &str, headers: &[(String, String)]) -> std::io::Result<()> {
    let mut out = format!("{line}\r\n");
    for (k, v) in headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("\r\n");
    w.write_all(out.as_bytes())
}

/// One request from the frame, passed to the dev server and its answer back.
fn serve(client: TcpStream, to: &Upstream, port: u16, fence: bool) -> std::io::Result<()> {
    let mut from = BufReader::new(client.try_clone()?);
    let mut client = client;
    let req = read_head(&mut from)?;
    // Only ever addressed as the loopback: the dev server is told it is asked for
    // as itself, so a page that rebinds a name of its own to here would get past
    // the dev server's own check of who is asking.
    if !req.get("host").is_some_and(loopback) {
        return respond(&mut client, "403 Forbidden", "text/plain", b"", &[]);
    }
    let here = format!("http://localhost:{port}");
    let there = to.origin();
    let swap = |v: &str| match v.strip_prefix(&here) {
        Some(rest) => format!("{there}{rest}"),
        None => v.to_string(),
    };

    let Ok(mut server) = TcpStream::connect((to.host.as_str(), to.port)) else {
        return respond(&mut client, "502 Bad Gateway", "text/html; charset=utf-8", waiting(&there).as_bytes(), &[]);
    };

    // The dev server sees itself asked for, by its own origin: Vite checks the
    // host, Next.js the origin of its own dev requests.
    let upgrade = req.has_token("connection", "upgrade") && req.get("upgrade").is_some();
    let mut headers: Vec<(String, String)> = req
        .headers
        .iter()
        // The body's length is said again below, once it is read: a server
        // turns away a request that says it twice.
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("accept-encoding") && (upgrade || (!hop(k) && !k.eq_ignore_ascii_case("content-length")))
        })
        .map(|(k, v)| match k.to_ascii_lowercase().as_str() {
            "origin" | "referer" => (k.clone(), swap(v)),
            _ => (k.clone(), v.clone()),
        })
        .collect();
    headers.insert(0, ("Host".into(), to.authority()));

    if upgrade {
        // Hot reload: the handshake goes through as asked, then the two
        // streams are joined until either side hangs up.
        write_head(&mut server, &req.line, &headers)?;
        server.write_all(from.buffer())?;
        let mut up = server.try_clone()?;
        let mut down = client.try_clone()?;
        let mut inner = from.into_inner();
        let a = std::thread::spawn(move || {
            let _ = std::io::copy(&mut inner, &mut up);
            let _ = up.shutdown(Shutdown::Write);
        });
        let _ = std::io::copy(&mut server, &mut down);
        let _ = down.shutdown(Shutdown::Both);
        let _ = a.join();
        return Ok(());
    }

    let body = read_body(&mut from, &req, false)?;
    headers.push(("Accept-Encoding".into(), "identity".into()));
    headers.push(("Connection".into(), "close".into()));
    if !body.is_empty() || req.get("content-length").is_some() || req.has_token("transfer-encoding", "chunked") {
        headers.push(("Content-Length".into(), body.len().to_string()));
    }
    write_head(&mut server, &req.line, &headers)?;
    server.write_all(&body)?;
    server.flush()?;

    let mut back = BufReader::new(server);
    let res = read_head(&mut back)?;
    let ok = res.line.split_whitespace().nth(1) == Some("200");
    let html = res.get("content-type").is_some_and(|t| t.to_ascii_lowercase().starts_with("text/html"));
    let encoded = res.get("content-encoding").is_some_and(|e| !e.eq_ignore_ascii_case("identity"));
    let inject = req.line.starts_with("GET ") && ok && html && !encoded;

    // Framing is this proxy's when the page is rewritten; otherwise the
    // server's own, copied as it is. The frame may always be framed.
    let headers: Vec<(String, String)> = res
        .headers
        .iter()
        .filter(|(k, _)| {
            let k = k.to_ascii_lowercase();
            k != "x-frame-options"
                && k != "content-security-policy"
                && k != "connection"
                && k != "keep-alive"
                && !(inject && (k == "content-length" || k == "transfer-encoding"))
        })
        .map(|(k, v)| match k.to_ascii_lowercase().as_str() {
            "location" => (k.clone(), v.strip_prefix(&there).map_or_else(|| v.clone(), |rest| format!("{here}{rest}"))),
            _ => (k.clone(), v.clone()),
        })
        .chain(std::iter::once(("Connection".to_string(), "close".to_string())))
        .chain(fence.then(|| ("Content-Security-Policy".to_string(), confined(port))))
        .collect();

    if inject {
        // The page goes on as it arrives: a dev server streams it, each part as it
        // is ready, and held whole the frame would show nothing until the slowest
        // had come. Only its start waits, until the head the agent goes in has
        // come. Its length is no longer the server's, so the close ends it.
        let mut headers = headers;
        headers.push(("Cache-Control".into(), "no-store".into()));
        write_head(&mut client, &res.line, &headers)?;
        let mut start = Some(Vec::new());
        stream_body(&mut back, &res, &mut |b| {
            if let Some(held) = start.as_mut() {
                held.extend_from_slice(b);
                if after_tag(&held.to_ascii_lowercase(), b"<head").is_none() && held.len() < HOLD {
                    return Ok(());
                }
                let page = with_agent(held);
                start = None;
                client.write_all(&page)?;
            } else {
                client.write_all(b)?;
            }
            client.flush()
        })?;
        if let Some(held) = start {
            client.write_all(&with_agent(&held))?;
        }
    } else {
        write_head(&mut client, &res.line, &headers)?;
        client.write_all(back.buffer())?;
        let mut rest = back.into_inner();
        // Copied as it arrives, so a stream of events is not held back.
        let mut buf = [0u8; 16 * 1024];
        loop {
            match rest.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    client.write_all(&buf[..n])?;
                    client.flush()?;
                }
            }
        }
    }
    client.flush()?;
    let _ = client.shutdown(Shutdown::Both);
    Ok(())
}

/// A Host naming this machine, with any port: `localhost` or a name under it
/// (which no public DNS can answer for), `127.0.0.1`, `[::1]`.
fn loopback(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    }
    .to_ascii_lowercase();
    name == "localhost" || name.ends_with(".localhost") || name == "127.0.0.1" || name == "[::1]"
}

/// The agent, first thing in the page's head, so it hears the page's own
/// console from the start. It takes itself out of the page as it runs: React
/// hydrates a server-rendered head in order, and would read a script left
/// there as the page's own first one, and call the page mismatched.
fn with_agent(page: &[u8]) -> Vec<u8> {
    let script = format!("<script data-blueprint-agent>document.currentScript.remove();\n{AGENT}</script>");
    let lower = page.to_ascii_lowercase();
    let at = after_tag(&lower, b"<head").or_else(|| after_tag(&lower, b"<html")).or_else(|| after_tag(&lower, b"<!doctype")).unwrap_or(0);
    let mut out = Vec::with_capacity(page.len() + script.len());
    out.extend_from_slice(&page[..at]);
    out.extend_from_slice(script.as_bytes());
    out.extend_from_slice(&page[at..]);
    out
}

/// How much of a page's start is held for its head: a page with none by then
/// gets the agent where with_agent can put it, and the rest is passed on.
const HOLD: usize = 64 * 1024;

/// Just past the end of the first `tag` in `lower` (a lowercased page), if it has come.
fn after_tag(lower: &[u8], tag: &[u8]) -> Option<usize> {
    let at = lower.windows(tag.len()).position(|w| w == tag)?;
    lower[at..].iter().position(|&c| c == b'>').map(|end| at + end + 1)
}

/// What the frame shows while the dev server is not answering: it tries again
/// every second, so a server that restarts comes back by itself. It tells the
/// tab each time, which goes back to the dev server if it was pointed at
/// another that has stopped.
fn waiting(origin: &str) -> String {
    format!(
        // A server that stopped never answers, so the page says where to see why.
        r#"<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>Waiting</title><script>window.__blueprint&&__blueprint.down()</script><body style="font:13px/1.6 -apple-system,system-ui,sans-serif;color:#85858e;display:grid;place-items:center;height:100vh;margin:0;text-align:center"><div>Waiting for {origin}…<br>If the dev server stopped, <b style="font-weight:500">Server</b> above shows its terminal.</div></body>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_addresses_dev_servers_print() {
        let u = Upstream::parse("http://localhost:5173/").unwrap();
        assert_eq!((u.host.as_str(), u.port), ("localhost", 5173));
        assert_eq!(Upstream::parse("0.0.0.0:3000").unwrap().authority(), "127.0.0.1:3000");
        assert_eq!(Upstream::parse("http://[::1]:8080/x?y").unwrap().authority(), "[::1]:8080");
        assert!(Upstream::parse("http://localhost/").is_none());
    }

    #[test]
    fn the_agent_goes_first_in_the_head() {
        let page = with_agent(b"<!DOCTYPE html><html lang=en><HEAD><title>x</title></head></html>");
        let page = String::from_utf8(page).unwrap();
        assert!(page.starts_with("<!DOCTYPE html><html lang=en><HEAD><script data-blueprint-agent>"));
        assert!(page.ends_with("<title>x</title></head></html>"));
        // A fragment with no head still gets it.
        assert!(String::from_utf8(with_agent(b"<p>hi")).unwrap().starts_with("<script"));
    }

    /// A dev server that answers once, as told.
    fn server(reply: &'static [u8]) -> (u16, std::thread::JoinHandle<String>) {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let head = read_head(&mut r).unwrap();
            let mut s = s;
            s.write_all(reply).unwrap();
            format!("{}\n{}", head.line, head.headers.iter().map(|(k, v)| format!("{k}: {v}")).collect::<Vec<_>>().join("\n"))
        });
        (port, t)
    }

    fn through(port: u16, request: &str) -> String {
        through_fenced(port, request, false)
    }

    fn through_fenced(port: u16, request: &str, fence: bool) -> String {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let me = l.local_addr().unwrap().port();
        let mut c = TcpStream::connect(("127.0.0.1", me)).unwrap();
        let (conn, _) = l.accept().unwrap();
        let to = Upstream { host: "127.0.0.1".into(), port };
        let h = std::thread::spawn(move || serve(conn, &to, me, fence).unwrap());
        c.write_all(request.replace("{me}", &me.to_string()).as_bytes()).unwrap();
        let mut out = String::new();
        c.read_to_string(&mut out).unwrap();
        h.join().unwrap();
        out
    }

    #[test]
    fn a_page_gets_the_agent_and_can_be_framed() {
        let (port, seen) = server(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nX-Frame-Options: DENY\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n<head>\r\n7\r\n</head>\r\n0\r\n\r\n",
        );
        let out = through(port, "GET / HTTP/1.1\r\nHost: localhost:{me}\r\nOrigin: http://localhost:{me}\r\nAccept-Encoding: gzip\r\n\r\n");
        assert!(out.contains("<head><script data-blueprint-agent>"));
        assert!(out.ends_with("</head>"));
        assert!(!out.to_ascii_lowercase().contains("x-frame-options"));
        assert!(!out.to_ascii_lowercase().contains("chunked"));
        // The server was asked as itself, for plain bytes.
        let seen = seen.join().unwrap();
        assert!(seen.contains(&format!("Host: 127.0.0.1:{port}")));
        assert!(seen.contains(&format!("Origin: http://127.0.0.1:{port}")));
        assert!(seen.contains("Accept-Encoding: identity") && !seen.contains("gzip"));
        assert!(!out.to_ascii_lowercase().contains("content-security-policy"));
    }

    /// A page from a project on an SSH host loads from its own preview alone, whatever the server said.
    #[test]
    fn a_page_from_an_ssh_host_reaches_nothing_else() {
        let (port, _) = server(b"HTTP/1.1 200 OK
Content-Type: text/html
Content-Security-Policy: default-src *
Content-Length: 13

<head></head>");
        let out = through_fenced(port, "GET / HTTP/1.1
Host: localhost:{me}

", true);
        let policies: Vec<&str> = out.lines().filter(|l| l.to_ascii_lowercase().starts_with("content-security-policy:")).collect();
        assert_eq!(policies.len(), 1);
        assert!(policies[0].contains("default-src 'self'") && !policies[0].contains('*'));
    }

    /// A dev server streams a page: its head at once, the rest as each part of
    /// it is ready. The frame starts on the head without waiting for the rest.
    #[test]
    fn a_page_is_passed_on_as_it_arrives() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let _ = read_head(&mut BufReader::new(s.try_clone().unwrap())).unwrap();
            let mut s = s;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n16\r\n<html><head></head><p>\r\n").unwrap();
            s.flush().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(1500));
            s.write_all(b"5\r\nlater\r\n0\r\n\r\n").unwrap();
        });
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let me = l.local_addr().unwrap().port();
        let mut c = TcpStream::connect(("127.0.0.1", me)).unwrap();
        let (conn, _) = l.accept().unwrap();
        let to = Upstream { host: "127.0.0.1".into(), port };
        let h = std::thread::spawn(move || serve(conn, &to, me, false).unwrap());
        c.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
        let t0 = std::time::Instant::now();
        let mut first = String::new();
        let mut r = BufReader::new(c);
        while !first.contains("<p>") {
            let mut buf = [0u8; 4096];
            let n = r.read(&mut buf).unwrap();
            assert!(n > 0, "the page ended before its start came");
            first.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        assert!(t0.elapsed().as_millis() < 1000, "the page's start waited {} ms for its end", t0.elapsed().as_millis());
        assert!(first.contains("<head><script data-blueprint-agent>"));
        let mut rest = String::new();
        r.read_to_string(&mut rest).unwrap();
        h.join().unwrap();
        assert!(format!("{first}{rest}").ends_with("<p>later"));
    }

    #[test]
    fn everything_else_is_copied_through() {
        let (port, _) = server(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:PORT/next\r\nContent-Length: 2\r\n\r\nok");
        let out = through(port, "GET /a.js HTTP/1.1\r\nHost: localhost:{me}\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 302 Found"));
        assert!(out.ends_with("\r\n\r\nok"));
        assert!(!out.contains("blueprint-agent"));
    }

    #[test]
    fn a_body_is_sent_on_with_its_length_said_once() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let head = read_head(&mut r).unwrap();
            let body = read_body(&mut r, &head, false).unwrap();
            let mut s = s;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").unwrap();
            (head.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("content-length")).count(), body)
        });
        through(port, "POST /api HTTP/1.1\r\nHost: 127.0.0.1:{me}\r\nContent-Length: 4\r\n\r\nping");
        assert_eq!(seen.join().unwrap(), (1, b"ping".to_vec()));
    }

    #[test]
    fn a_server_that_is_down_is_waited_for() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let out = through(port, "GET / HTTP/1.1\r\nHost: [::1]:{me}\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 502"));
        assert!(out.contains("http-equiv=\"refresh\""));
    }

    #[test]
    fn a_name_rebound_to_the_loopback_is_turned_away() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let out = through(port, "GET / HTTP/1.1\r\nHost: evil.example:{me}\r\n\r\n");
        assert!(out.starts_with("HTTP/1.1 403"));
        assert!(through(port, "GET / HTTP/1.1\r\n\r\n").starts_with("HTTP/1.1 403"));
        assert!(loopback("app.localhost:3000") && loopback("LOCALHOST") && !loopback("localhost.evil.io:80") && !loopback("127.0.0.1.nip.io"));
    }
}
