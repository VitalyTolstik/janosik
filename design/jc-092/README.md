# JC-092 · Epic deeplinks

The canonical link is `/board/<board-id>?epic=<epic-id>`, with the configured app base prepended when deployed below the site root (for example `/app/board/<board-id>?epic=<epic-id>`). The link carries the stable epic ID. A recipient needs access to the board.

Opening a tile adds an entry to browser history. Direct visits, reloads, Back and Forward resolve the epic from the board data. Closing the detail removes the epic parameter and preserves the board filters. A stale epic ID is cleared with an error toast.

## Screenshot matrix

Full-viewport Chrome screenshots at 1×, captured on an isolated self-host test stack with seeded board data.

| Viewport  | Theme | Language | Context menu                   | Key hover                        | Keyboard focus                   | Success toast                    |
| --------- | ----- | -------- | ------------------------------ | -------------------------------- | -------------------------------- | -------------------------------- |
| 390×844   | light | EN       | [menu](menu-390-light-en.png)  | [hover](hover-390-light-en.png)  | [focus](focus-390-light-en.png)  | [toast](toast-390-light-en.png)  |
| 390×844   | light | RU       | [menu](menu-390-light-ru.png)  | [hover](hover-390-light-ru.png)  | [focus](focus-390-light-ru.png)  | [toast](toast-390-light-ru.png)  |
| 390×844   | dark  | EN       | [menu](menu-390-dark-en.png)   | [hover](hover-390-dark-en.png)   | [focus](focus-390-dark-en.png)   | [toast](toast-390-dark-en.png)   |
| 390×844   | dark  | RU       | [menu](menu-390-dark-ru.png)   | [hover](hover-390-dark-ru.png)   | [focus](focus-390-dark-ru.png)   | [toast](toast-390-dark-ru.png)   |
| 768×1024  | light | EN       | [menu](menu-768-light-en.png)  | [hover](hover-768-light-en.png)  | [focus](focus-768-light-en.png)  | [toast](toast-768-light-en.png)  |
| 768×1024  | light | RU       | [menu](menu-768-light-ru.png)  | [hover](hover-768-light-ru.png)  | [focus](focus-768-light-ru.png)  | [toast](toast-768-light-ru.png)  |
| 768×1024  | dark  | EN       | [menu](menu-768-dark-en.png)   | [hover](hover-768-dark-en.png)   | [focus](focus-768-dark-en.png)   | [toast](toast-768-dark-en.png)   |
| 768×1024  | dark  | RU       | [menu](menu-768-dark-ru.png)   | [hover](hover-768-dark-ru.png)   | [focus](focus-768-dark-ru.png)   | [toast](toast-768-dark-ru.png)   |
| 1440×900  | light | EN       | [menu](menu-1440-light-en.png) | [hover](hover-1440-light-en.png) | [focus](focus-1440-light-en.png) | [toast](toast-1440-light-en.png) |
| 1440×900  | light | RU       | [menu](menu-1440-light-ru.png) | [hover](hover-1440-light-ru.png) | [focus](focus-1440-light-ru.png) | [toast](toast-1440-light-ru.png) |
| 1440×900  | dark  | EN       | [menu](menu-1440-dark-en.png)  | [hover](hover-1440-dark-en.png)  | [focus](focus-1440-dark-en.png)  | [toast](toast-1440-dark-en.png)  |
| 1440×900  | dark  | RU       | [menu](menu-1440-dark-ru.png)  | [hover](hover-1440-dark-ru.png)  | [focus](focus-1440-dark-ru.png)  | [toast](toast-1440-dark-ru.png)  |
| 1920×1080 | light | EN       | [menu](menu-1920-light-en.png) | [hover](hover-1920-light-en.png) | [focus](focus-1920-light-en.png) | [toast](toast-1920-light-en.png) |
| 1920×1080 | light | RU       | [menu](menu-1920-light-ru.png) | [hover](hover-1920-light-ru.png) | [focus](focus-1920-light-ru.png) | [toast](toast-1920-light-ru.png) |
| 1920×1080 | dark  | EN       | [menu](menu-1920-dark-en.png)  | [hover](hover-1920-dark-en.png)  | [focus](focus-1920-dark-en.png)  | [toast](toast-1920-dark-en.png)  |
| 1920×1080 | dark  | RU       | [menu](menu-1920-dark-ru.png)  | [hover](hover-1920-dark-ru.png)  | [focus](focus-1920-dark-ru.png)  | [toast](toast-1920-dark-ru.png)  |

- **Context menu** shows the localized copy action after right-clicking the epic name.
- **Key hover** shows the copy icon beside `EP-1` while the pointer is over the key.
- **Keyboard focus** shows the same button with a focus ring and its localized tooltip after Tab. The tooltip fits above the title.
- **Success toast** confirms that Enter copied the link while the detail stays open.
- **Clipboard failure** shows the error toast when both clipboard paths fail. [390 dark RU](error-390-dark-ru.png) · [1440 light EN](error-1440-light-en.png)

The browser test checks the clipboard contents, middle-click activation, direct navigation, reload, history, member access, touch activation, focus, and viewport geometry. [Playwright spec](../../e2e/tests/app/boards/epic-deeplink.spec.ts)

To regenerate the matrix, run from the repository root with free test ports.

```bash
E2E_JC092_VISUAL_DIR="$PWD/design/jc-092" \
  E2E_PORT=46192 E2E_MAIL_PORT=49192 \
  npm run test:docker -w e2e -- tests/app/boards/epic-deeplink.spec.ts
```
