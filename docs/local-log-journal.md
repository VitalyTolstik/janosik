# Local diagnostic journal

Open **Admin → Settings → Observability → Logs**. Paste a support code to search
the retained journal across all sources. Use the event filters for recent
activity or choose a custom period. The event details show the outcome separately
from the HTTP status, provide related IDs and can copy a single diagnostic record.

| Source | Diagnostic examples | Verification |
| --- | --- | --- |
| API | Login and OAuth outcomes, command conflicts, upload limits, SSE termination | Backend HTTP tests, request-log unit tests |
| API workers | Queue acceptance, attempts, retries, skips and terminal outcomes | Queue-attribution and worker tests |
| API runtime | Migration and index phases, PostgreSQL and Redis transitions, collector faults | Health tests, collector tests, container startup checks |
| MCP | Tool success, refused calls, cancellation, timeout, related upstream IDs | MCP HTTP/stdio tests |
| Browser | Route, render, chunk, network and service worker failures | Browser diagnostics HTTP tests, PWA tests |
| Proxy | Rejected bodies, upstream failures and missing static assets | Collector tests and scaled proxy smoke checks |

The journal defaults to ten SQLite files with 100 MiB per file. An instance
owner can change the per-file limit to 100–1,000 MiB in 100 MiB steps. A lower
total budget may evict whole segments starting with the oldest. An already
large segment stops growing after the limit is lowered and remains readable
until retention evicts it. The limit persists with the journal volume. The API
records the owner's intent before applying a change. Retrying the same save
after an interrupted response recovers the original outcome without applying
the change again.

Personal keys have no log read capability by default. A key owner can enable
**Read own diagnostic logs** in the API-key editor. The MCP connection retains a
separate random proof even if several connections use one key. Creating or
adopting a different board session selects its own proof. Only an exact
code lookup is available, with up to 50 records and no instance statistics.
Instance administrators can look up browser and former-connection codes in the
admin journal.

The collector and its proxy ingress use a private Compose network. The stock
stack generates separate credentials for API and migration publishing, MCP
publishing, journal reads, and retention changes. App and MCP containers mount
only their respective credentials read-only. API, browser and MCP publishers
use bounded queues or retries. The proxy ingress only accepts gateway incidents
and listens on its own internal network. Caddy uses best-effort UDP
for gateway diagnostics and keeps a local structured copy. Nginx keeps a local
structured copy and mirrors its error responses to the collector with a short
deadline. If the collector is unavailable, check the bounded container logs
for startup, gateway and collector events. Browser diagnostics wait for the tab
to regain connectivity for up to 24 hours, including across reloads. The
journal filters by the incident's reported time and counts known queue losses.
Pagination follows arrival order so a delayed incident does not reorder pages.
Page URLs, credentials, error text and stack traces stay out of these reports. For the shipped Caddy configuration use the supported
`caddy:2-alpine` image.

Run the actual-size SQLite rotation check with
`JANOSIK_TEST_FULL_JOURNAL=1 node --test log-journal/store.test.mjs`.
