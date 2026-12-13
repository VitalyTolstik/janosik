/** API and static assets belong to the isolated Janosik instance. */
export const instanceUrl =
  process.env.E2E_INSTANCE_URL ?? "http://127.0.0.1:4300/";
export const appUrl =
  process.env.E2E_APP_URL ?? new URL("app/", instanceUrl).href;
export const mailUrl = process.env.E2E_MAIL_URL ?? "http://127.0.0.1:4802/";

/** Absolute app URL for an entry query such as `?lng=en&mode=register`. */
export function appEntry(query = ""): string {
  return new URL(query, appUrl).href;
}
