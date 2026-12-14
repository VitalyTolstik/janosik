# Local diagnostic journal

Open **Admin → Settings → Observability → Logs**. Copy `X-Request-Id` from
the response headers in the browser's Network tab and paste it into the
support code field. This works for successful responses as well as errors.
Ordinary error screens omit technical details. If the device was offline,
there may be no HTTP response to inspect. Use the event filters for recent
activity or choose a custom period. The event details show the outcome separately
from the HTTP status, provide related IDs and can copy a single diagnostic record.

| Source | Diagnostic examples | Verification |
| --- | --- | --- |
| API | Login and OAuth outcomes, command conflicts, upload limits, SSE termination | Backend HTTP tests, request-log unit tests |
| API workers | Queue acceptance, attempts, retries, skips and terminal outcomes | Queue-attribution and worker tests |
| API runtime | Migration and index phases, PostgreSQL and Redis transitions, collector faults | Health tests, collector tests, container startup checks |
| MCP | Tool success, refused calls, cancellation, timeout, related upstream IDs | MCP HTTP/stdio tests |
| Browser | Uncaught JavaScript errors, unhandled promise rejections, route, render, chunk, network and service worker failures | Browser diagnostics HTTP tests, PWA tests |
| Proxy | Successful responses, cache outcomes, disconnects, rejected bodies and upstream failures | Collector tests and scaled proxy smoke checks |

A request for `/` on a self-host installation appears as `app` with status
302. A legacy documentation path can still produce `docs` with status 404.
Existing `site` and `docs` records remain readable. Changing the optional
documentation address does not forward these requests to an external site.
For a consistent database and journal backup, see [recovery](runbooks.md#backup).

The journal defaults to ten SQLite files with 100 MiB per file. An instance
owner can change the per-file limit to 100–1,000 MiB in 100 MiB steps. A lower
total budget may evict whole segments starting with the oldest. An already
large segment stops growing after the limit is lowered and remains readable
until retention evicts it. The limit persists with the journal volume. The API
records the owner's intent before applying a change. Retrying the same save
after an interrupted response recovers the original outcome without applying
the change again. The collector keeps the latest **128** receipts, including
conflicts, in `retention.json`. The storage estimate includes this file.
Each save carries the revision shown when editing began. A successful save
changes that revision even if the limit subsequently returns to its former
value. Once the first receipt expires, unknown unversioned saves also get
HTTP 409. Refresh the settings and review the current limit before submitting
a new change. Reserve room for a second small file during atomic updates.

Personal keys have no log read capability by default. A key owner can enable
**Read own diagnostic logs** in the API-key editor. The MCP connection retains a
separate random proof even if several connections use one key. Creating or
adopting a different board session selects its own proof. Only an exact
code lookup is available, with up to 50 records per page and no instance statistics.
The API seals the continuation cursor for the exact support code and connection,
and re-checks token permission on each page.
Instance administrators can look up browser and former-connection codes in the
admin journal.

The collector and its proxy ingress use a private Compose network. The stock
stack generates separate credentials for API and migration publishing, MCP
publishing, journal reads, and retention changes. App and MCP containers mount
only their respective credentials read-only. API, browser and MCP publishers
use bounded queues or retries. The scale overlay sends structured proxy events over UDP to
`journal-proxy-ingress:5514` on an internal network. Start the collector before
the proxy so Nginx can resolve that name. Standalone Nginx sends to
`127.0.0.1:5514` by default. Change the syslog destination if the collector
runs in another network namespace. The collector counts rejected and duplicate
datagrams. To check for loss before reception, compare the local proxy output
with the journal by request ID. If the collector is unavailable, check the bounded container logs
for startup, gateway and collector events. Browser diagnostics wait for the tab
to regain connectivity for up to 24 hours, including across reloads. The
journal filters by the incident's reported time and counts known queue losses.
Pagination follows arrival order so a delayed incident does not reorder pages.
Page URLs, credentials, error text and stack traces stay out of these reports. For the shipped Caddy configuration use the supported
`caddy:2-alpine` image.

Run the actual-size SQLite rotation check with
`JANOSIK_TEST_FULL_JOURNAL=1 node --test log-journal/store.test.mjs`.

## Collector access and credential rotation

Configure all four `JANOSIK_JOURNAL_{WRITE,MCP,READ,MANAGE}_TOKEN_FILE`
paths on the collector. Each role requires an independent 32-byte random
value stored as 64 lowercase hexadecimal characters. The collector generates
a missing file in a configured, writable directory on first startup. A missing
path, unreadable file, invalid value or duplicate grant stops startup before
binding any listeners. The only diagnostic is `journal_credentials_invalid`.
The API needs the write, read and manage mounts. MCP needs only its own mount.

1. Pause ingress, drain the outbox and stop all publishers, then stop
   `log-journal`. Keep the old credential set in protected storage for
   rollback, unless the incident requires its immediate revocation.
2. Stage four independent replacements in the corresponding credential
   volumes using the deployment's secret manager. Restrict each file to the
   collector user (mode 0600). Replace each file atomically within its
   directory. Keep client mounts read-only and never print file contents.
3. Start the collector and check its health. Restart the publishers so that
   replacement mounts are available. The API and MCP read the mounted file
   for each request. Confirm a fresh API and MCP event appears in the admin
   journal, check the outbox drains and verify old grants return HTTP 403
   using a protected test client.
4. If validation fails, keep ingress paused. Restore the entire previous
   set only if trusted, or generate a new set, then repeat validation.

## Object history

Choose **Card** and enter its short key or internal ID. For an internal ID
that looks like a key, enter `id:JC-007`. When several boards use the same
epic number, select the board before interpreting the result. Switch between
reads, changes and failures and follow a related object to inspect its history.
A move can appear under both columns and the card. A retry has a separate
request ID and a replay does not add another committed change.

The history endpoint requires master-panel authentication. PostgreSQL
stores request attempts and typed references in `JournalAttempt` and
`JournalRelation`. A caller's operation ID is a hint scoped to a verified
identity and credential. Each attempt gets its own internal UUID, even if a
trusted gateway reuses an HTTP request ID. The timeline orders events by
start time, with the sequence number breaking ties. Refresh to see late events.

An HTTP 200 confirms the response status, not that the browser received the
entire body. To find an interrupted download, search the response ID. An
incident can join this result only when the client attempt ID matches a
response from the API, optionally through one recorded gateway hop. The
database stores matching digests to handle late arrival in either order.
Unmatched browser reports stay separate. A disconnect before the headers
were sent has no HTTP status. A disconnect after that retains the sent status.

Board commands commit the affected references and ordered steps in their
transaction. Refused attempts do not create a change. A crash before the
final update can leave an attempt pending. A disconnected response alone
does not prove a write was rolled back. Other endpoint outcomes use the
server response and available typed evidence. Avoid inferring success for
an unconfirmed side effect.

### Data boundaries and upgrades

The migration establishes the observation start and a database-specific
namespace. API startup retries a failed registry read twice, then stops if
the database or migration is still unavailable. This prevents a replica
from writing conflicting references. The separate SQLite collector is
not required for API startup. Account, credential, session and nonstandard object references use
a keyed digest. Rotating the JWT secret does not split a history. Preserve the
registry with the database. Deleting a business object keeps its minimal
pseudonymous history accessible to instance administrators. Rotation removes
technical detail separately. The ledger contains no copies of titles, free
text, payloads, session proofs or credentials. Treat database backups as
sensitive. A pseudonymous index is still linkable by an authorized operator.

After deploying migrations, count the pre-migration commands and activities
before indexing the available evidence.

- With Compose, run `docker compose exec --user node app node dist/scripts/backfill-journal.js`.
  Append `--apply` to write the index.
- From the repository root, build the API and run `npm run backfill:journal -w backend`.
  Append `-- --apply` to write the index.

The operation uses pages of 100, is restartable, and leaves original rows untouched. It
does not invent request IDs, response status or missing details. Run before
normal command and activity retention removes the source evidence. Keep
the original backup until the counts and example histories have been checked.

### Durability and capacity

An enabled API collector uses a PostgreSQL outbox. The request outcome, its
references and the pending technical detail are written together. A worker
leases up to 32 entries for 30 seconds. A partial response contains the
accepted count and zero-based `rejectedIndices`. The worker marks the
corresponding attempts failed, increments the rejection count and releases
the accepted items as sent in one transaction. When an older collector
returns only a partial count, the worker probes individual UUIDs. Unknown
responses and connection failures retry with the same IDs and back off up
to 60 seconds. SQLite suppresses duplicate details while they are retained.

MCP retains up to 256 queued records in memory and reuses their transport
IDs on retries. Pending records can be lost when that process exits. An
explicit refusal increments the sender's rejection counter and produces a
local `journal_rejected` warning. The collector reports refused entries in
its own rejection count, suppressing repeats for the last 4,096 rejected
publisher IDs since startup. These counters describe the same refusals.
Transport loss markers cover local overflow or excessive record size only.

A configured read credential lets the API pull a minimal
index of collector-only events, including MCP, browser, proxy and collector
receipts. The reader advances a shared checkpoint in the same transaction
as those rows. Pages scan up to 256 entries and normally refresh every 15
seconds. Browser incidents use a source-specific identity derived from their
event and incident ID, so a delayed retry after eviction remains one ledger
entry. The collector records each read locally without publishing it back.

The initial read checks whether rotation has overtaken the beginning of
observation. Later reads compare a fingerprint of all entries through the
saved position, including prior segments. An unprovable legacy position,
a missing prefix or divergent restored files trigger a rescan of retained
entries and a persistent incomplete-history warning. Existing index entries
are preserved. The check cannot reconstruct missing rows. Stop all writers
and the collector before taking or restoring a matched PostgreSQL dump,
upload archive and complete journal volume, including `retention.json`.

The admin history warns at 80% of 65,536 queued details. At capacity, the
attempt remains in PostgreSQL with failed delivery. Check the rejected count,
free space, collector availability and permissions before retrying. Oversized
individual details are also marked failed. The queue is a separate disk
budget from the ten rotating files. The long-term index grows with traffic
and the number of related objects. Monitor table and index sizes, backups
and WAL separately. If PostgreSQL itself stops accepting writes, the API
limits its in-flight work to 512 and buffers up to 256 retries in memory.
A process crash or exhaustion of this reserve can lose evidence. Check
`history_unavailable` and `history_buffer_full` in process logs. A write
requiring an atomic command history cannot commit if that write fails.

Run `node scripts/journal-load.mjs` with a **disposable** local
`TEST_DATABASE_URL` ending in `_test` after migrations. It clears the test
database. The collector uses a temporary SQLite directory. The test simulates
lost acknowledgements and a collector outage, restarts the API, compares IDs
in both stores and reports CPU, RSS, backlog and disk usage. It deliberately
does not measure a production server.

| Local reference run, 200 cards | HTTP p95 / p99, ms | CPU, ms | Peak RSS, MiB | Peak sampled backlog |
| --- | ---: | ---: | ---: | ---: |
| 60 requests, 3 clients, no API history/outbox | 28.5 / 40.5 | 355 | 427 | 0 |
| 60 requests, 3 clients, enabled | 30.5 / 36.8 | 497 | 460 | 8 |
| 120 requests, 12 clients, no API history/outbox | 44.3 / 61.5 | 665 | 448 | 0 |
| 120 requests, 12 clients, enabled | 60.9 / 82.6 | 854 | 482 | 18 |
| 36 requests, 6 clients, collector down | 40.9 / 41.5 | 267 | 484 | 34 |

The measured 224 IDs include eight 25-command batches. They produced 5,474
references. SQLite occupied 225,280 bytes and the three PostgreSQL tables
with indexes occupied 2,801,664 bytes. At one request per second with that
mix, 1,000 MiB corresponds to roughly 12.1 days of detail and PostgreSQL
would grow by roughly 1.01 GiB per day at the same ratio. These rough ratios
include setup, collector overhead, page allocation and test fixtures.
Whole-file eviction, background traffic and repeated large board reads change
the result. The baseline uses the same test process and skips just the HTTP
ledger and outbox work. The memory figures include the test runner.

The two JSON panels show allowlisted diagnostic facts. They omit raw request
and response bodies. For a published record, paste the `deliveryId` from its
details into the support code field to check the collector receipt. The
receipt counts submitted and accepted records. The collector writes its own
HTTP events directly to local storage to avoid a feedback loop.

## Browser incidents and SSE connections

The admin observability snapshot reports open board, public share and inbox
SSE streams on the serving API process. Presence sessions are counted separately.
The monitor keeps at most 60 one-minute samples in memory, including idle
minutes. Refresh the snapshot to see additional samples. Restarting the process
clears the samples and the cumulative slow-reader drop count. A load balancer
can send successive snapshots to different processes.

The loaded UI and service worker stamp browser diagnostics with the package
version and the same asset identifier as the build's `version.json`. Two
deployments with identical build output can share that identifier. Older
records and development sessions can contain only the version. An offline
retry retains the original event's release.

The global window listeners record `browser.javascript` for uncaught runtime
errors and `browser.unhandled_rejection` for unhandled promise rejections.
They capture a coarse section and the release, never exception text, URLs,
stack traces or rejection values. Existing React reports take precedence for
the same error object. Bursts of each event in a section are coalesced for ten
seconds. Resource load errors are excluded from the JavaScript category.
The listeners do not cancel the browser's normal handling.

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

The support lookup follows explicit MCP and proxy links one hop to the API
for every distinct upstream ID on the current page. Further pages have their
own links. Missing or truncated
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

The EP-16 contract tests check 237 registered HTTP method and route pairs,
94 MCP tool identifiers including optional tools, 81 public API error codes,
55 board actions, 11 browser incident types and all four levels. They also
check lifecycle, queue and gateway codes. The tests exercise both languages.
CI also compares actual instrumented HTTP requests and SDK calls with the
registered operations. The two read-only share POST guards return only 405.
The basic health endpoint always returns 200. Its readiness counterpart
covers dependency failure. The coverage reporter rejects a missing expected
outcome. Runtime tests include delayed browser delivery, interrupted transfers,
queue retries, proxy rejection, storage outages, separate credentials and rotation.
These checks do not imply that every possible production failure can be recovered.

From the repository root with the workspace dependencies installed, run

```sh
npm test -w ui -- src/admin/journal-coverage.test.ts src/admin/journal-diagnosis.test.ts src/admin/JournalPage.test.tsx src/utils/browser-diagnostics.test.ts
npm test -w shared -- src/log-journal.test.ts
npm test -w mcp
JANOSIK_TEST_FULL_JOURNAL=1 node --test log-journal/*.test.mjs
```

With a dedicated backend test database, also run the journal HTTP,
card-intent, workflow, request log, readiness and queue tests. The HTTP tests
reset the test database. The real-size rotation fixture occupies SQLite pages
with padding and uses regular appends to trigger rotation. It checks lookup,
eviction and restart without filling a live journal.

### PostgreSQL capacity

The admin journal shows the allocated bytes for the history tables and their
indexes separately from the delivery queue. The SQLite retention control
does not cap PostgreSQL. Set `JANOSIK_JOURNAL_HISTORY_BUDGET_MIB` to an
operational budget (default 10240 MiB). The API warns at 80% and at the
budget, without purging history or rejecting writes. Keep the budget below
the available volume capacity. Monitor free space on the database host,
WAL, backups and growth of other applications separately.

Each API process measures every five minutes and keeps up to a day of
observations in memory. The change shown spans the actual timestamps on
that replica and starts anew after restart. A failed sample is unavailable,
not zero usage. Check PostgreSQL capacity and available disk on a warning.
Provision space before exhaustion. Back up the journal registry with the
database and verify coordinated restore before any maintenance.
