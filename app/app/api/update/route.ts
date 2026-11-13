import { ping } from "@/lib/server/telemetry";
import { checkUpdate, updateStatus } from "@/lib/server/update";

/**
 * `GET` → `{version, ready}`: the release running, and the one staged for the next restart (null for none). Asking looks for a newer one, at most every 6 hours.
 * It is also the one thing the open app asks every minute, so it is what tells the dashboard Blueprint is in use (lib/server/telemetry.ts).
 */
export function GET() {
  checkUpdate();
  void ping();
  return Response.json(updateStatus());
}
