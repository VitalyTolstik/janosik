// Keep diagnostics limited to a filename and a reason. Never log matched bytes.
const markers = new Map([
  // OAuth refresh tokens carry the login timestamp, or 0 for legacy sessions.
  ["Janosik token", /\b(?:jnk_[\w-]{24,}|jnko_(?:\d{13}|0)_[\w-]{64})/u],
  ["GitHub token", /\b(?:gh[pousr]_|github_pat_)[\w-]{30,}/u],
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u],
  [
    "credentials in URL",
    /(?:postgres(?:ql)?|redis|https?):\/\/(?!user:password@localhost:5433\/janosik)[\w.-]+:[^\s/@]+@/iu,
  ],
  [
    "local build path",
    /(?:^|[\s"'(=])\/(?:home|Users|root|tmp|mnt|workspace)\/[\w.-]+\//mu,
  ],
  ["Windows build path", /[A-Z]:[\\/]+(?:Users|workspace)[\\/]/iu],
]);

export function checkContent(entries) {
  for (const [name, bytes] of entries) {
    const text = bytes.toString("latin1");
    for (const [reason, marker] of markers) {
      if (marker.test(text)) throw new Error(reason + " in " + name);
    }
  }
}
