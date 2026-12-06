//! Files a terminal names, opened in an editor tab (components/agent/file-tab.tsx):
//! a path an agent printed, or the `[Image #N]` Claude Code shows for an
//! image pasted into it. Any file the user can read, not only the project's,
//! since agents point at other checkouts and at Claude's own temp folder.
//!
//! A terminal on an SSH host names the host's files: those are read and
//! written there, by its blueprintd (scripts/remote/blueprintd.ts).

use std::fs;
use std::path::{Path, PathBuf};

/// Where a reference printed in a terminal at `cwd` points, if it is a file.
#[tauri::command]
pub async fn file_resolve(text: String, cwd: String, session: Option<String>, host: Option<String>) -> Option<String> {
    if let Some(host) = host {
        let found = on_host(host, move |r| r.call("resolve", serde_json::json!({ "text": text, "cwd": cwd, "session": session }))).await.ok()?;
        return found.as_str().map(String::from);
    }
    resolve_here(text, cwd, session)
}

/// A call to `host`'s blueprintd, off the main thread.
async fn on_host<T: Send + 'static>(host: String, f: impl FnOnce(&crate::ssh::Remote) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let remote = crate::ssh::remote(&host).ok_or_else(|| format!("Not connected to {host}."))?;
    tauri::async_runtime::spawn_blocking(move || f(&remote)).await.map_err(|e| e.to_string())?
}

fn resolve_here(text: String, cwd: String, session: Option<String>) -> Option<String> {
    let found = match image_number(&text) {
        Some(n) => pasted_image(&cwd, session.as_deref(), n),
        None => {
            let p = match text.strip_prefix("~/") {
                Some(rest) => PathBuf::from(std::env::var_os("HOME")?).join(rest),
                None => Path::new(&cwd).join(&text),
            };
            p.is_file().then_some(p)
        }
    }?;
    Some(fs::canonicalize(&found).unwrap_or(found).to_string_lossy().into_owned())
}

fn image_number(text: &str) -> Option<u32> {
    text.strip_prefix("[Image #")?.strip_suffix(']')?.parse().ok()
}

/// Claude Code keeps a pasted image at `/tmp/claude-<uid>/<cwd, slugged>/<session>/images/<n>.<ext>`.
/// Without the session, the newest conversation in that folder that has image `n`.
fn pasted_image(cwd: &str, session: Option<&str>, n: u32) -> Option<PathBuf> {
    let slug: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for tmp in fs::read_dir("/tmp").ok()?.flatten() {
        if !tmp.file_name().to_string_lossy().starts_with("claude-") {
            continue;
        }
        let project = tmp.path().join(&slug);
        let sessions: Vec<PathBuf> = match session {
            Some(s) => vec![project.join(s)],
            None => fs::read_dir(&project).into_iter().flatten().flatten().map(|e| e.path()).collect(),
        };
        for dir in sessions {
            let Some(image) = image_in(&dir.join("images"), n) else { continue };
            let when = fs::metadata(&image).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            if best.as_ref().is_none_or(|(t, _)| when > *t) {
                best = Some((when, image));
            }
        }
    }
    best.map(|(_, p)| p)
}

fn image_in(dir: &Path, n: u32) -> Option<PathBuf> {
    let stem = n.to_string();
    fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| p.is_file() && p.file_stem().is_some_and(|s| s == stem.as_str()))
}

#[tauri::command]
pub async fn file_read(path: String, host: Option<String>) -> Result<tauri::ipc::Response, String> {
    if let Some(host) = host {
        // Each byte as the char of the same number (latin1), which JSON carries whole.
        let text = on_host(host, move |r| r.call("bytes", serde_json::json!({ "path": path }))).await?;
        let bytes = text.as_str().ok_or("Not a file.")?.chars().map(|c| c as u8).collect::<Vec<u8>>();
        return Ok(tauri::ipc::Response::new(bytes));
    }
    fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

/// Writes `text` over the file, unless it changed on disk since it was read
/// as `expected`: the editor never overwrites what another program wrote.
#[tauri::command]
pub async fn file_write(path: String, text: String, expected: String, host: Option<String>) -> Result<(), String> {
    if let Some(host) = host {
        return on_host(host, move |r| r.call("save", serde_json::json!({ "path": path, "text": text, "expected": expected }))).await.map(drop);
    }
    let now = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if now != expected {
        return Err("stale".into());
    }
    fs::write(&path, text).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_and_image_refs() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.sql"), "select 1").unwrap();
        let cwd = dir.path().to_string_lossy().into_owned();
        assert!(Path::new(&resolve_here("a.sql".into(), cwd.clone(), None).unwrap()).ends_with("a.sql"));
        assert_eq!(resolve_here("missing.sql".into(), cwd.clone(), None), None);
        assert_eq!(image_number("[Image #4]"), Some(4));
        assert_eq!(image_number("[Image #x]"), None);
    }

    /// Against a real host: `BLUEPRINT_SSH_TEST_HOST=<alias> cargo test files -- --ignored`.
    #[test]
    #[ignore]
    fn a_file_a_terminal_on_a_host_names_is_found_read_and_saved_there() {
        let cache = tempfile::tempdir().unwrap();
        let (remote, close) = crate::ssh::connect_for_test(cache.path(), 1);
        let host = Some(remote.host.clone());
        let home = remote.call("hello", serde_json::json!({})).unwrap()["home"].as_str().unwrap().to_string();
        let dir = format!("{home}/.blueprint-remote/test-files");
        let every_byte: String = (0..=255u8).map(|b| format!("\\{b:03o}")).collect();
        let script = format!("mkdir -p {dir} && printf 'one\\n' > {dir}/a.md && printf '{every_byte}' > {dir}/b.bin");
        remote.call("run", serde_json::json!({ "script": script })).unwrap();
        use tauri::async_runtime::block_on as run;
        let found = run(file_resolve("a.md".into(), dir.clone(), None, host.clone()));
        assert_eq!(found.as_deref(), Some(format!("{dir}/a.md").as_str()));
        assert_eq!(run(file_resolve("missing.md".into(), dir.clone(), None, host.clone())), None);
        run(file_write(format!("{dir}/a.md"), "two\n".into(), "one\n".into(), host.clone())).unwrap();
        assert_eq!(run(file_write(format!("{dir}/a.md"), "three\n".into(), "one\n".into(), host.clone())).unwrap_err(), "stale");
        let raw = |path: String| match tauri::ipc::IpcResponse::body(run(file_read(path, host.clone())).unwrap()).unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(b) => b,
            other => panic!("{other:?}"),
        };
        assert_eq!(raw(format!("{dir}/a.md")), b"two\n");
        assert_eq!(raw(format!("{dir}/b.bin")), (0..=255u8).collect::<Vec<u8>>(), "every byte comes back as it is");
        remote.call("run", serde_json::json!({ "script": format!("rm -rf {dir}") })).unwrap();
        close();
    }
}
