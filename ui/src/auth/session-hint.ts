/**
 * Browser-local hint that this profile had a session at the last boot.
 *
 * The refresh token itself is an httpOnly cookie, so the app cannot read it
 * before `POST /auth/refresh` answers. The hint is never used for
 * authorization: it only decides which boot skeleton is shown (the app chrome
 * for a returning user, a neutral one for a first visit). It is cleared
 * whenever the server confirms there is no session, and kept on transport
 * failures so a later retry still opens with the app layout.
 */
const SESSION_HINT_KEY = "janosik:session-hint";

export function hasSessionHint(): boolean {
  try {
    return localStorage.getItem(SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function setSessionHint(active: boolean): void {
  try {
    if (active) localStorage.setItem(SESSION_HINT_KEY, "1");
    else localStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    /* Storage unavailable: the hint is an optimization only. */
  }
}
