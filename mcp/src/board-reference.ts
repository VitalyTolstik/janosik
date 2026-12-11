import { boardIdSchema, idSchema } from "./schemas.js";

/** Only parses the reference. Reads always use the configured MCP instance. */
export function parseBoardReference(input: string | undefined) {
  const value = input?.trim();
  if (!value || !/^(?:https?:\/\/|\/(?!\/))/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, "http://janosik.invalid");
  } catch {
    return null;
  }
  const match = /\/board\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  const boardId = boardIdSchema.parse(decodeURIComponent(match[1]!));
  return { boardId, params: url.searchParams };
}

export function linkTarget(
  params: URLSearchParams,
  idParam: string,
  keyParam: string,
) {
  const ids = params.getAll(idParam);
  const keys = params.getAll(keyParam);
  if (ids.length > 1 || keys.length > 1 || (ids.length && keys.length)) {
    throw new Error(
      "The link names more than one target. Use a link containing a single ID or key.",
    );
  }
  if (keys.length) return { issueKey: idSchema.parse(keys[0]) };
  if (ids.length) return { id: idSchema.parse(ids[0]) };
  return undefined;
}
