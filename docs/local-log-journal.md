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


## Diagnosing an incident

Use the support code in the administrator journal. For example, a request to
read a card by internal ID can contain a board key such as `JC-129`. A scoped
404 now identifies the attempted lookup, the key and the board when available.
The operator can resolve the key on that board and supply the internal ID.
This result says nothing about whether a particular card exists elsewhere.
Historical records without these fields cannot be reconstructed.

A row shows the event, HTTP status, observed outcome and suggested action.
A failed transfer can follow HTTP 200. An unconfirmed write requires a state
check before submitting it again. The diagnostic copy includes the explanation
and the displayed identifiers. Use **Find by run ID** or **Find by command ID**
on a row for an exact match on that field. Use **Events around this time** for
a five-minute window on either side. Neighboring records are outside the
confirmed chain.

The support lookup follows one explicit MCP-to-API hop for up to eight distinct
upstream IDs per page, prioritizing failed responses. Missing or truncated
links, unavailable indexes on full older files, and expired page cursors are
reported separately. An exact match on a command or run ID does not prove a
shared user session. Connection-scoped MCP reads never expand related records,
return admin context or expose collector health.

The collector validates new context fields again when reading stored records.
The allowed fields are typed board or card references, bounded issue keys,
a lookup reason, an actor category, command preconditions and counts, retry
delay in seconds, job attempts, and a coarse browser section. The section
stays with an offline incident. Its URL and query parameters are omitted.
Local stdio publication requires a configured `JANOSIK_JOURNAL_URL` and the
dedicated MCP publisher credential file on a protected install. It is off
by default. The sender caps a batch at 32 records and 24 KiB of UTF-8 data.

A current storage or proxy intake failure is visible on the next successful
administrator read. The collector reports its own faults and recoveries in the
process log to avoid recursive writes. A failed API bootstrap also attempts a
bounded diagnostic delivery when the collector is reachable. Configuration
failures before initialization, unreported client incidents, delivery gaps
and expired files are outside the searchable history.

## Verification scope

The EP-16 contract tests scan 236 distinct static controller method/path pairs,
94 MCP tool identifiers including optional tools, 81 public API error codes,
55 board actions, 11 browser incident types and all four levels. They also
check lifecycle, queue and gateway codes. The tests exercise both languages.
These are catalog checks. Runtime coverage uses representative generated
incidents, including delayed browser delivery, transfers, queue retries,
proxy rejection, storage outages, credential separation and rotation.

From the repository root with the workspace dependencies installed, run

```sh
npm test -w ui -- src/admin/journal-coverage.test.ts src/admin/journal-diagnosis.test.ts src/admin/JournalPage.test.tsx src/utils/browser-diagnostics.test.ts
npm test -w shared -- src/log-journal.test.ts
npm test -w mcp
JANOSIK_TEST_FULL_JOURNAL=1 node --test log-journal/store.test.mjs
```

With a dedicated backend test database, also run the journal HTTP,
card-intent, workflow, request log, readiness and queue tests. The HTTP tests
reset the test database. The real-size rotation fixture occupies SQLite pages
with padding and uses regular appends to trigger rotation. It checks lookup,
eviction and restart without filling a live journal.
