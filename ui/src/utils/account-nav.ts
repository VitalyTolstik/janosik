import { appPath } from "./app-path";
import { WORKSPACE_SEARCH } from "./search-params";

/**
 * Account panel deep links (TASK-177.6, RP-08).
 *
 * The account panel is a routed workspace screen: `?account=<section>` opens
 * it on the requested section, so a notification can carry a real `<a href>`
 * (middle-click, Cmd+click and a cold refresh all work). Nested forms are a
 * second-level view inside the panel (`?accountView=<view>`), replaced in
 * place the way the epic family replaces its list/create/detail screens.
 */
export const ACCOUNT_SECTION_IDS = [
  "profile",
  "security",
  "tokens",
  "preferences",
  "data",
] as const;

export type AccountSection = (typeof ACCOUNT_SECTION_IDS)[number];

export function isAccountSection(
  value: string | null,
): value is AccountSection {
  return (
    value !== null && (ACCOUNT_SECTION_IDS as readonly string[]).includes(value)
  );
}

/**
 * Nested views of a section (RP-08): forms that replace the panel content
 * instead of a centered modal. `token-edit` carries the key id in `token`.
 */
export const ACCOUNT_VIEW_IDS = [
  "email-change",
  "token-create",
  "token-edit",
] as const;

export type AccountView = (typeof ACCOUNT_VIEW_IDS)[number];

export function isAccountView(value: string | null): value is AccountView {
  return (
    value !== null && (ACCOUNT_VIEW_IDS as readonly string[]).includes(value)
  );
}

/** The query param that opens the account panel. */
export const ACCOUNT_QUERY_PARAM = "account";

/** The query param naming the nested view inside the account panel. */
export const ACCOUNT_VIEW_PARAM = "accountView";

/** The key id a `token-edit` view edits. */
export const ACCOUNT_TOKEN_PARAM = "token";

/** Router-relative address of `pathname` with the account panel open. */
export function accountPath(
  pathname: string,
  search: string,
  section: AccountSection,
): string {
  const params = new URLSearchParams(search);
  params.delete(WORKSPACE_SEARCH);
  params.delete(ACCOUNT_VIEW_PARAM);
  params.delete(ACCOUNT_TOKEN_PARAM);
  params.set(ACCOUNT_QUERY_PARAM, section);
  return `${pathname}?${params.toString()}`;
}

/** Site-root-relative href for a fresh tab or a copied link. */
export function accountHref(
  pathname: string,
  search: string,
  section: AccountSection,
): string {
  return appPath(accountPath(pathname, search, section));
}
