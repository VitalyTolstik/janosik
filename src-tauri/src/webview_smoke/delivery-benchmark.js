// Manual release benchmark, executed only in the isolated test WebView.
(async () => {
  let phase = 0;
  const wait = (ready, timeout = 8000) =>
    new Promise((resolve, reject) => {
      if (ready()) {
        resolve();
        return;
      }
      const observer = new MutationObserver(() => {
        if (ready()) {
          observer.disconnect();
          clearTimeout(timer);
          resolve();
        }
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Missing card"));
      }, timeout);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    });
  const visible = (column, index) => {
    const list = document.querySelector(
      '[data-workspace-scroll="timing-col-' + column + '"]',
    );
    return (
      list &&
      [...list.querySelectorAll('[data-testid="card-title"]')].some(
        (el) =>
          el.getClientRects().length > 0 &&
          el.textContent === "Sample card " + index,
      )
    );
  };
  try {
    await wait(() => visible(0, 0) && visible(1, 1));
    phase = 1;
    const session =
      await window.__TAURI_INTERNALS__.invoke("desktop_bootstrap");
    const headers = {
      Authorization: "Bearer " + session.accessToken,
      "Content-Type": "application/json",
    };
    const base = "http://127.0.0.1:" + session.port + "/api/v1";
    const boards = await (await fetch(base + "/boards", { headers })).json();
    if (!Array.isArray(boards) || boards.length !== 1)
      throw new Error("Missing board");
    const url =
      base + "/boards/" + encodeURIComponent(boards[0].id) + "/commands";
    const samples = [];
    async function lane(index) {
      let column = index;
      for (let move = 0; move < 100; move++) {
        const to = index + (move % 2 === 0 ? 2 : 0);
        const start = performance.now();
        phase = 2;
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            commandId: "render-" + index + "-" + move,
            action: {
              type: "MOVE_CARD",
              cardId: "timing-card-" + index,
              fromColumnId: "timing-col-" + column,
              toColumnId: "timing-col-" + to,
              fromIndex: 0,
              toIndex: 0,
              at: Date.now(),
            },
          }),
        });
        if (!response.ok) throw new Error("Move rejected");
        await response.json();
        phase = 3;
        await wait(() => visible(to, index), 5000);
        samples.push(performance.now() - start);
        column = to;
      }
    }
    await Promise.all([lane(0), lane(1)]);
    samples.sort((a, b) => a - b);
    const p = (n) => samples[Math.ceil(n * samples.length) - 1].toFixed(2);
    document.title = [
      "JD-delivery",
      samples.length,
      p(0.5),
      p(0.95),
      p(1),
    ].join(":");
  } catch {
    document.title = "JD-delivery:failed-" + phase;
  }
})();
