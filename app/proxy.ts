import { NextResponse, type NextRequest } from "next/server";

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
  if (TOKEN && request.headers.get("x-blueprint-token") !== TOKEN) return new NextResponse("Not paired.", { status: 401 });
  return NextResponse.next();
}

export const config = { matcher: "/((?!api/credit/relay|_next/static|_next/image).*)" };
