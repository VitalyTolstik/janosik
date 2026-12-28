# FAQ and troubleshooting

Short answers to common questions. Each one links to the page that owns the
detail.

## What license is Janosik under?

AGPL-3.0, copyright 2026 Vitali Toustsik. You may use, self-host, fork and
modify it, including commercially. The one condition AGPL-3.0 adds is that if
you run a modified version as a network service, you must offer its source to
the people who use it.

The license covers the code, not the name. "Janosik" and the feather logo
identify this project. Forks are welcome under a different name and logo, and
must not present themselves as the official Janosik. See the
[Trademark policy](https://github.com/VitalyTolstik/janosik/blob/main/TRADEMARK.md).

## Should I self-host Janosik?

You can run Janosik as a single container image and keep your data on your own
server. See the [Self-hosting guide](self-hosting.md) to get started. For Cloud
signup availability, check the Janosik Cloud offer on the [Janosik website](https://janosik.app/).

## Where is my data stored?

The standard stack uses PostgreSQL for board data and `janosik-uploads`
for attachments and avatars. The [diagnostic journal](admin/monitoring.md)
has its own volume, `janosik-journal`.

## Does it work offline?

The PWA can reopen cached interface assets. Editing needs a connection.
If the server is unreachable, keep a separate copy of unsaved text before
reloading. The client does not queue changes for later delivery.

## How do I back up my data?

Save a consistent copy of PostgreSQL, uploads, the journal when present
and the matching configuration. Test restoration on an isolated instance.
Janosik does not schedule or verify server backups. See
[Backup and restore](runbooks.md).

## Can I move boards between instances?

Use JSON export and import for board data. The export excludes uploaded files
and agent history. For a complete instance follow the [recovery procedure](runbooks.md).

## Why is my card missing?

Clear filters, expand the epic, check the archive and confirm that the link
opens the right board. See [Search and saved views](user-guide/navigation.md).

## Why is the approved card still in review?

Approval permits a particular plan. The agent still has to apply it.
Check **Agents → Runs** and [follow the decision](user-guide/agent-practice.md).

## Which browsers are supported?

Janosik is a PWA built with React 18. It installs and runs in modern browsers
that support service workers and progressive web apps.

## Which Node.js version does the backend need?

Node.js 22.17 or newer; the repository pins **24** in `.nvmrc` (`nvm use`), and
that is what CI runs. The backend `engines` field enforces the minimum. Check
with `node -v`. The from-source steps are in
[Self-hosting](self-hosting.md).

## Is email delivered out of the box?

**Email delivery is off by default.** The [local installer](getting-started.md)
allows the first account on an empty database without SMTP when
`ALLOW_BOOTSTRAP_USER` is enabled. For normal password registration,
configure [Email service](admin/settings.md).

For development from source, Mailpit captures test messages on
127.0.0.1:1025 and displays them at http://localhost:8025.

```bash
docker run -d --name janosik-mailpit -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit:v1.27.2
```

## How do agents and scripts use the API?

Create a key in **Account → API keys**. Send it in the
`Authorization: Bearer jnk_<token>` header. Both the owner's role and the
key's scope apply. A board administrator with an Admin key can list and send
board invitations subject to the board policy. Sign in through the browser
to accept personal invitations or manage your profile, keys, password or email.

If the API returns `409 approval_required`, it has already created a request for
that exact plan. Wait for a board administrator to review it in the browser.
After approval, repeat the same operation with `X-Approval-Id`.
See the [API reference](api/index.md) and [board commands](api/commands.md).
