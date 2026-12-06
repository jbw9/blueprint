/**
 * Calls about the open blueprint go where its project is: this computer's server, or, for a
 * project on an SSH host, that host's server through the tunnel (proxy.ts sends a call tagged with
 * the host there). The blueprint's provider names the host as it opens one.
 */
let openHost: string | undefined;

export function setOpenHost(host: string | undefined) {
  openHost = host;
}

export const currentHost = () => openHost;

/** `fetch`, tagged with `host` (the open blueprint's, unless named; null for this computer) when it is on an SSH host. */
export function apiFetch(input: string, init?: RequestInit, host: string | null | undefined = openHost): Promise<Response> {
  if (!host) return fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set("x-blueprint-host", host);
  return fetch(input, { ...init, headers });
}

/** An API address for an element that fetches it itself (an image), with the host in its query. */
export function apiUrl(url: string, host: string | undefined = openHost): string {
  return host ? `${url}${url.includes("?") ? "&" : "?"}bphost=${encodeURIComponent(host)}` : url;
}
