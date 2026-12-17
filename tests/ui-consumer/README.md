# UI package consumer

Run these checks at the repository root with Node 24, npm dependencies installed
and Playwright Chromium available.

```sh
UI_BASE=/app/ npm run build -w ui
VITE_API_URL=https://unused.invalid/api npm run pack:library -w ui
npm run test:library -w ui
```

The pack command stages `.artifacts/runtime/ui.tgz` independently of the
standalone build. The library uses the same-origin `/api/v1` client. The
test installs the archive in a temporary directory with npm ci, checks public
declarations, builds the [fixture](fixture/src/main.tsx) with Vite and runs
both builds against synthetic board and master sessions on loopback.

## Host contract

Use the package's `index.html` as the application document and provide
`src/main.tsx` at its existing entry. The [Vite plugin](fixture/vite.config.ts)
supplies Janosik's public directory, recovery document, worker and version
manifest. Import `@janosik/ui/style.css` and call `mountApp` once with
`base: import.meta.env.BASE_URL`. Omit `locale` to respect the language
handoff and saved preference. React, React DOM, React Router, i18next and
react-i18next are peers shared with the host.

Register a lazy page with a key matching `x-[a-z0-9][a-z0-9-]*`, both labels
and an explicit role list. The board panel uses `?panel=<key>`. The optional
`boardAction` supplies the icon inside the native button and compact menu.
Settings and user pages use `?tab=<key>` within their existing admin routes.
`@janosik/ui/admin` exposes the console's page header and panel primitives.
The host must authorize each request on its server. The visibility checks in
the app control rendering and loading only.

The optional `userListPage` replaces the users index at `/admin/users` for
the listed roles. User details keep their native routes. Only this slot
receives `UserListPageProps.createUser(input, { signal })`, bound to the
master ID and role that opened the page. Pass an email and optionally a
display name and password. If you omit the password, show the returned
`temporaryPassword` once and never log or persist it.
