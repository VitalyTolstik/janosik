---
name: Bug report
about: Something is broken or behaves unexpectedly
title: ""
labels: bug
assignees: ""
---

<!--
Before filing: search existing issues, and check the README quick start.
Security problems must NOT be reported here — see SECURITY.md.
-->

## What happened

A clear description of the bug and what you expected instead.

## Steps to reproduce

1.
2.
3.

## Environment

- Product image tag or commit, API version and UI version (`/app/version.json`):
- For guide issues, include language, page path and documented release if available:
- How you run it (Docker Compose / dev `npm run dev` / other):
- Browser & OS (for UI issues):
- Served over HTTPS or plain HTTP:
- Behind a reverse proxy (nginx/Caddy/…)? If yes, `TRUST_PROXY` value:

## Diagnostics (optional)

Give the approximate time with time zone, the operation and what appeared
on screen. A request ID is optional. If you have one in the browser's
Network panel, share it privately with your instance administrator.

An instance administrator can open **Settings → Observability → Logs**,
look up the request or filter by time and source, then expand the event.
Share only the operation, result code, HTTP status and approximate duration
after checking that they reveal no private data.

Do not paste raw logs, diagnostic exports, console dumps, HAR files, request
bodies, headers, keys, private URLs or `.env`. Crop screenshots and remove
names, identifiers and board content. Follow [SECURITY.md](https://github.com/VitalyTolstik/janosik/blob/main/SECURITY.md)
for security concerns.
