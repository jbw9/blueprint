import { loadBlueprint, remoteOf, rootOf } from "@/lib/server/blueprints";

/** A project's blueprint as the page opens it, for the app on another computer that lists this host's projects. */
export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("blueprint") ?? undefined;
  const open = loadBlueprint(id);
  if (!open || open.name !== id) return Response.json(null);
  open.file.RUN.url ??= remoteOf(open.file.RUN);
  open.file.RUN.root = rootOf(open.file.RUN);
  return Response.json(open);
}
