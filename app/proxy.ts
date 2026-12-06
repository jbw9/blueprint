import { NextResponse, type NextRequest } from "next/server";
import { HOST_HEADER, HOST_PARAM, hostLink, isHostName, TOKEN_HEADER } from "@/lib/server/hosts";

/**
 * This server answers only to the names of this machine. A site that points its own name at
 * 127.0.0.1 (DNS rebinding) would otherwise read its pages as same-origin, the credit's relay
 * secret among them (app/api/credit). The relay is left out: it checks that secret itself, and
 * Proxy would hold every call's body in memory first.
 */
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * On an SSH host (scripts/remote/blueprintd.ts) the server is reached through a tunnel any program
 * of that host's users could also open, so every call there carries the token it was paired with.
 */
const TOKEN = process.env.BLUEPRINT_REMOTE_TOKEN;

export function proxy(request: NextRequest) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL.has(host)) return new NextResponse("Not this host.", { status: 421 });
  if (TOKEN && request.headers.get(TOKEN_HEADER) !== TOKEN) return new NextResponse("Not paired.", { status: 401 });
  // A call about a project on an SSH host goes to that host's server, through its tunnel.
  const remote = request.headers.get(HOST_HEADER) ?? request.nextUrl.searchParams.get(HOST_PARAM);
  if (remote !== null && !TOKEN && request.nextUrl.pathname.startsWith("/api/")) {
    const link = isHostName(remote) ? hostLink(remote) : undefined;
    if (!link) return NextResponse.json({ error: `Not connected to ${remote}.` }, { status: 502 });
    const url = new URL(`http://127.0.0.1:${link.web}${request.nextUrl.pathname}`);
    request.nextUrl.searchParams.forEach((v, k) => k !== HOST_PARAM && url.searchParams.append(k, v));
    const headers = new Headers(request.headers);
    headers.delete(HOST_HEADER);
    headers.set(TOKEN_HEADER, link.token);
    return NextResponse.rewrite(url, { request: { headers } });
  }
  return NextResponse.next();
}

export const config = { matcher: "/((?!api/credit/relay|_next/static|_next/image).*)" };
