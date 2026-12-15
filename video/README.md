# Janosik video sources

## Release film in English and Russian

From the Janosik repository root, use Node 24 and the checked-in lockfile.
For a dedicated editing checkout, install just this workspace. Skip install
scripts for this isolated install because the root Git hook setup depends on
Husky, which is not part of the video workspace.

```sh
npm ci -w video --include-workspace-root=false --ignore-scripts
npm run render:film -w video
```

The render uses the approved demo captures and local fonts. It needs no
Janosik credentials, database or website checkout. On the first run Remotion
downloads Chrome Headless Shell. Allow space for both 4K encodes and temporary
frames. On Linux the renderer also needs the system libraries used by Chrome.

The output directory defaults to `video/artifacts/media/`. Set `MEDIA` to an
absolute directory to stage a separate build. Each language produces three
files, `janosik-en` or `janosik-ru` with these extensions.

| File | Contents |
| --- | --- |
| `.mp4` | Silent H.264, 3840 × 2160, 24 fps, 600 frames, 25 seconds |
| `.webp` | 1600 × 900 WebP poster from frame 42 (quality 90) |
| `.vtt` | Six WebVTT cues timed to the shots |

### Edit and verify

- Open `npm run studio -w video` and choose `Film-en` or `Film-ru`. Edit titles,
  copy and captions in [timeline.json](src/film/timeline.json). The same
  timings drive the four chapter indicators and subtitles.
- Replace a changed screen in `public/film/{en,ru}/` using a disposable board.
  Keep the original framing and check the crop in [Film.tsx](src/film/Film.tsx).
  For the run panel, `frames/<n>.png` holds each distinct frame at its first
  frame number, starting at zero. Update the ordered numbers in `recording`
  for each locale. Each frame stays visible until the next one. After frame
  53 the camera pans over `run.png`. Review the source images at full size for
  private data before staging them. Keep browser state, cookies, keys and raw
  takes out of Git.
- Run `npm run test:film -w video` for the source checks. For a faster preview
  run `npm run render:film -w video -- --stills`. It writes the posters,
  captions and eight proof images per language in `film-proof/` alongside
  the media directory. Render both full films after reviewing the proofs.
- Verify the four links in the site's player at **0 s** (Card), **6.5 s**
  (Plan), **11 s** (Approval) and **15 s** (Run). Check the last six seconds
  for a readable run log in both languages.
- Copy the approved English demo and approval film into
  [the public media directory](../docs/guide/media/). Keep the filenames
  used in the [README](../README.md) and check playback after merging.
  The website ships its own localized videos, captions and posters.
  The application and MCP images exclude these documentation assets.

## Short feature clips

These older loops have their own slugs. The recording pipeline uses
Playwright with a disposable board, while the Remotion compositions use
the shared design tokens. Both produce the same slugs, so run one pipeline
at a time. Neither is required to rebuild the release film.

### Requirements for recording short clips

- Node 24 and `ffmpeg` on the PATH (the recording pipeline shells out to it).
- A running Janosik stack reachable over HTTP (the dev/test server, default
  `http://localhost:3210`), with `backend/.env` present so the seed can mint
  tokens.
- Playwright browsers: `npx playwright install chromium ffmpeg` (once).

### Recording pipeline

```bash
npm run seed -w video      # create the demo users + a realistic board
npm run record -w video    # record every clip, light and dark, into record/out
npm run terminal -w video  # the self-host clip (real command output)
npm run encode -w video    # trim + encode into video/artifacts/media
npm run clips -w video     # seed, record, terminal, encode in one go
```

`seed` creates seven demo users (`@janosik.demo`, all verified) and a
`Product roadmap` board with four columns, twelve cards, labels, due dates,
assignees, a checklist and comments. It is idempotent: matching users are
deleted and recreated first. It also logs each user in once to capture the
refresh cookie the recorder injects, so no login screen appears in the footage.

`record` captures each clip at 1280×800 (16:10, the site slot's aspect ratio),
rendered at 2x device scale for crisp text. It records both themes by seeding
`janosik-theme` before the app boots. The hero and realtime clips open extra
browser contexts (teammates) so presence and live updates are real. Refresh
tokens rotate on every use, so the recorder carries the rotated cookie from one
context to the next; run `seed` immediately before `record`.

`terminal` runs the documented start-up commands for real, captures their
stdout, and plays that output in a terminal recorded by Playwright. Every line
is real command output.

`encode` reads the offsets in `record/out/manifest.json` and writes, per clip
and theme, an `mp4` (H.264), a `webm` (VP9) and a `jpg` poster into
`video/artifacts/media/`: `<slug>.*` for light, `<slug>-dark.*` for dark. Those
artifacts are imported into the standalone site after review.

Raw takes and the seed manifest live in `video/record/out/` and
`video/record/.state.json` (both git-ignored).

### Remotion pipeline

```bash
npm run studio -w video   # live preview (Remotion Studio)
npm run render -w video   # render the six short compositions into video/artifacts/media
```

The first render downloads Remotion's Chrome Headless Shell.
`render` writes the same slugs as the recording pipeline.

```
src/
  index.ts            entry point (imports the brand CSS, registers the root)
  Root.tsx            one authored <Composition> per clip (Studio-editable)
  styles/theme.css    light site palette by default; `.dark` for the app theme
  lib/                layout, motion, fonts, shared types
  components/         the board mockup primitives
  compositions/       the six clips
scripts/
  copy-assets.mjs     copies fonts + the brand mark into public/ (git-ignored)
  render.mjs          bundles once, renders every clip (mp4 + webm + poster)
record/
  seed.mjs            demo users + board via the API
  record.mjs          Playwright recordings of the real UI
  terminal.mjs        the self-host clip from real command output
  encode.mjs          trim + encode into video/artifacts/media
```

### Short clip slugs

| Slug | Slot (`MediaSlot` variant) |
| --- | --- |
| `hero-swarm` | `swarm` (hero) |
| `feature-board` | `board` |
| `feature-realtime` | `realtime` |
| `feature-cards` | `cards` |
| `feature-sharing` | `sharing` |
| `feature-watch` | `watch` |
| `feature-selfhost` | `selfhost` (open-source band) |

Each clip is 1280×800 (16:10) and loops: its last frame returns to the first.

`feature-watch` is recorded only (there is no Remotion composition for it), so
the recording pipeline is the only source for that slot.

### Theme

A clip is baked video, so it cannot follow CSS variables at runtime. Every
pipeline writes both variants, so a consumer can select a file matching its theme.

## CI

The static job checks the film sources without encoding. The `video` job in
[CI](../.github/workflows/ci.yml) renders the short compositions and both
release films on a version tag or a manual dispatch outside nightly E2E.
Download the `janosik-clips` artifact for review. Publishing stays manual.
