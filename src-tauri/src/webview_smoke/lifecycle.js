// Count application connections only. Never copy credentials or payloads.
(() => {
  const streams = {
    board: { opened: 0, active: 0 },
    personal: { opened: 0, active: 0 },
  };
  const subscriptions = Object.values(streams);
  const original = window.fetch;
  let stage = 1;
  let editor;
  let hidden = 0;
  let next = 0;
  let baseline;
  let suspended;
  let firstRequest;
  const fail = () => {
    document.title = "JD-failed-" + stage;
  };
  const check = (ok) => {
    if (!ok) throw new Error("Lifecycle assertion failed");
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (test) => {
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      if (test()) return;
      await sleep(50);
    }
    check(false);
  };
  window.fetch = function (...args) {
    const url = String(args[0]);
    const stream = /\/events\?since=\d+&client=/.test(url)
      ? streams.board
      : url.endsWith("/users/me/events")
        ? streams.personal
        : null;
    if (url.includes("/api/v1/") && suspended && !firstRequest)
      firstRequest = performance.now();
    const request = original.apply(this, args);
    if (stream) {
      const signal = args[1].signal;
      request.then((response) => {
        if (!response.ok || signal.aborted) return;
        stream.active++;
        stream.opened++;
        signal.addEventListener(
          "abort",
          () => {
            stream.active--;
            if (subscriptions.every((s) => !s.active)) {
              suspended = performance.now();
              firstRequest = undefined;
              hidden++;
            }
          },
          { once: true },
        );
      }, fail);
    }
    return request;
  };

  const enter = (value) => {
    editor.focus();
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    ).set.call(editor, value);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const same = () => {
    check(editor.isConnected && editor.value === "Lifecycle retained");
    check(editor.selectionStart === 3 && editor.selectionEnd === 8);
    check(subscriptions.every((s) => s.active === 1));
  };
  const hide = () => {
    same();
    document.title = "JD-hide-" + next++;
  };

  window.__jdLifecycle = async () => {
    try {
      await until(() => subscriptions.every((s) => s.active === 1));
      stage = 2;
      document.querySelector('[data-testid="card-title"]').click();
      await until(() => {
        editor = Array.from(
          document.querySelectorAll(
            '[data-workspace-panel][data-testid="card-dialog"] textarea',
          ),
        ).find(
          (el) =>
            el.value === "WebView live card" && el.getClientRects().length,
        );
        return editor;
      });
      stage = 3;
      await sleep(300);
      baseline = subscriptions.map((s) => s.opened);
      hidden = 0;
      enter("Lifecycle retained");
      editor.setSelectionRange(3, 8);
      hide();
    } catch {
      fail();
    }
  };

  window.__jdResume = async (cycle, idleSeconds) => {
    try {
      stage = 4;
      check(cycle + 1 === next && hidden === next && suspended !== undefined);
      await until(() => subscriptions.every((s) => s.active === 1));
      if (cycle === 11) check(firstRequest - suspended >= idleSeconds * 1000);
      // WebView2's browser process still allocates its startup buffers several
      // seconds after the editor first appears. Settle both samples equally.
      await sleep(cycle === 0 || cycle === 10 ? 10000 : 300);
      stage = 5;
      same();
      check(subscriptions.every((s, i) => s.opened === baseline[i] + next));
      if (cycle !== 11) return hide();
      stage = 6;
      enter("Lifecycle quit");
      document.title = "JD-quit-" + Date.now();
    } catch {
      fail();
    }
  };
})();
