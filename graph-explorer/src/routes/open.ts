// Where a link from a PHIS page lands: PHIS names an item by its full URI, the portal by the short one, with its name.
//   GET /api/open?type=<portal type>&uri=<URI> -> { id, type, label }
import { authedGetOne, compactUri, respondOpenSilexErrors } from "../opensilex.ts";
import type { RouteHandler } from "../http.ts";
import { NODE_TYPES } from "../node-types.ts";

export const handleOpen: RouteHandler = async (req, res, { pathname, searchParams }) => {
  if (pathname !== "/api/open" || req.method !== "GET") return false;
  const type = searchParams.get("type") ?? "";
  const uri = searchParams.get("uri");
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!Object.hasOwn(NODE_TYPES, type) || !uri) {
    reply(400, { error: "view not implemented for this type" });
    return true;
  }
  await respondOpenSilexErrors(res, async () => {
    const dto = (await authedGetOne(NODE_TYPES[type].getUrl(uri))).result;
    const id = await compactUri(String(dto.uri ?? uri));
    reply(200, { id, type, label: String(dto.name ?? dto.title ?? dto.filename ?? id) });
  });
  return true;
};
