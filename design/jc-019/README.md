# JC-019 — agent token name in the Watch feed

The Watch author cell now names the API token behind an agent event, keeping
the **AI** badge. The token owner moves to a muted second line under the name
so two tokens of one account can be told apart while the human behind them
stays visible. Legacy agent rows without `agentName` keep the owner fallback;
human and system-admin rows are unchanged.

Captured against the local Janosik core board (real activity, incl. `фыв` and
other stored token names). Full viewport captures, 1× CSS pixels.

## Matrix

| Width | Theme | EN | RU |
| --- | --- | --- | --- |
| 390×844 | light | [EN](watch-390-light-en.png) | [RU](watch-390-light-ru.png) |
| 390×844 | dark | [EN](watch-390-dark-en.png) | [RU](watch-390-dark-ru.png) |
| 1440×900 | light | [EN](watch-1440-light-en.png) | [RU](watch-1440-light-ru.png) |
| 1440×900 | dark | [EN](watch-1440-dark-en.png) | [RU](watch-1440-dark-ru.png) |

## Long stored token names

The matrix above starts on page 1, where the demo activity happens to use the
short `фыв` token. These extra captures scroll to real rows for
`temporary-reviewer-done` and `temporary-reviewer-merged-batch`:

- [1440 dark RU](watch-1440-dark-ru-long-token.png) — the fixed 6–10 rem author
  column truncates both same-prefix names to `temporary-revi…`; their full
  values stay in the title. **Known limitation:** at 1440 px these two tokens
  are not distinguishable at a glance.
- [390 dark RU](watch-390-dark-ru-long-token.png) — the stacked mobile author
  line shows the whole name and owner without overflow.

## What to check

- author line reads `фыв AI` (EN) / `фыв ИИ` (RU); the badge is a flex sibling,
  not a middle dot;
- the owner (`Test User`) is the muted second line, not the primary label;
- at 1440 px long token names truncate to `temporary-revi…` with the full value
  in the title; at 390 px the stacked author line shows the whole name and the
  cell does not overflow;
- the AI badge keeps its localized tooltip and the author cell does not
  overflow at either width;
- the existing token/session/run chips remain in the row body.

The behaviour is covered by `ui/src/components/board/WatchView.test.tsx`:
two token names under one owner, a legacy row without `agentName`, unchanged
human/admin labels, a loaded history page and a new live event.
