import { appBasePrefix } from "@/common/ui-base";
import { env } from "@/config/env";

// Leave room for the cookie name and attributes within the browser's 4 KiB limit.
const MAX_ENCODED_RETURN_BYTES = 3800;

/** The provider may only return the browser to a route in the user app. */
export function oauthReturnUrl(path: unknown): URL {
  const prefix = appBasePrefix();
  const fallback = new URL(prefix, env.PUBLIC_ORIGIN);
  if (
    typeof path !== "string" ||
    path.length > MAX_ENCODED_RETURN_BYTES ||
    !path.startsWith(prefix) ||
    path.startsWith("//") ||
    /[\\\r\n\t]/.test(path)
  ) {
    return fallback;
  }

  const url = new URL(path, fallback);
  const route = url.pathname.slice(prefix.length);
  if (
    url.origin !== fallback.origin ||
    !url.pathname.startsWith(prefix) ||
    encodeURIComponent(url.pathname + url.search + url.hash).length >
      MAX_ENCODED_RETURN_BYTES ||
    !/^(?:|board\/[^/]+\/?|agents(?:\/[^/]+)?\/?)$/.test(route)
  ) {
    return fallback;
  }
  return url;
}
