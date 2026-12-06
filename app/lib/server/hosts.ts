/**
 * SSH hosts this app is connected to: the local port of each one's tunnel to its Blueprint server
 * (scripts/remote/blueprintd.ts), and the token it was paired with, which the app writes as it
 * connects (src-tauri/src/ssh.rs, `record`). proxy.ts sends a host's calls there, and the page's
 * render asks it for a project of the host's.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VAULT } from "@/lib/server/vault";

export type HostLink = { web: number; token: string };

const FILE = join(VAULT, "hosts.json");

export const HOST_HEADER = "x-blueprint-host";
export const HOST_PARAM = "bphost";
export const TOKEN_HEADER = "x-blueprint-token";

/** An ssh alias as `~/.ssh/config` spells one: nothing a URL or a shell would read twice. */
export const isHostName = (h: unknown): h is string => typeof h === "string" && /^[A-Za-z0-9._@-]{1,253}$/.test(h);

function read(): Record<string, HostLink> {
  try {
    return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  } catch {
    return {};
  }
}

export function hostLink(host: string): HostLink | undefined {
  const l = read()[host];
  return l && Number.isInteger(l.web) && typeof l.token === "string" ? l : undefined;
}

/** A call to `host`'s Blueprint server, from this one; refused if the host isn't connected. */
export async function hostFetch(host: string, path: string, init: RequestInit = {}): Promise<Response> {
  const l = hostLink(host);
  if (!l) throw new Error(`Not connected to ${host}.`);
  const headers = new Headers(init.headers);
  headers.set(TOKEN_HEADER, l.token);
  return fetch(`http://127.0.0.1:${l.web}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15_000) });
}
