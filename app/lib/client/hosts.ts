import { invoke } from "@tauri-apps/api/core";

/** What src-tauri/src/ssh.rs's `ssh_connect` answers. */
type Connected = { web: number; token: string; home: string };

const connecting = new Map<string, Promise<Connected>>();

/**
 * Connects to SSH host `host`, installing and starting Blueprint's server there the first time. The
 * app records the tunnel for this computer's server (lib/server/hosts.ts), so calls about the
 * host's projects reach it. One connection at a time per host; a failure is forgotten so the next
 * try starts afresh.
 */
export function connectHost(host: string): Promise<Connected> {
  let p = connecting.get(host);
  if (!p) {
    p = invoke<Connected>("ssh_connect", { host });
    connecting.set(host, p);
    p.catch(() => connecting.delete(host));
  }
  return p;
}

export const sshHosts = () => invoke<string[]>("ssh_hosts");

/** The folders in `path` on `host`, and `path` as the host resolved it. */
export const sshDirs = (host: string, path: string) => invoke<{ path: string; dirs: string[] }>("ssh_dirs", { host, path });
