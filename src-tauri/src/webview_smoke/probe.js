// Executed inside the platform WebView, under the packaged CSP and origin.
// Each stage reports only a number and an HTTP status. No headers are logged.
(async () => {
  const { invoke } = window.__TAURI_INTERNALS__;
  let step = 1;
  let status = 0;
  const check = (ok) => {
    if (!ok) throw new Error("WebView check failed");
  };
  const rendered = async (matches) => {
    for (let i = 0; i < 200; i++) {
      if (matches()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (step === 10) {
      const { stream, error } = window.__jdSmoke;
      step = 10 + stream + error * 10;
      if (!AbortSignal.any) step = 40;
    }
    check(false);
  };
  try {
    const { port, accessToken } = await invoke("desktop_bootstrap");
    const api = async (path, body) => {
      status = 0;
      const response = await fetch(
        "http://127.0.0.1:" + port + "/api/v1/" + path,
        {
          method: body ? "POST" : "GET",
          mode: "cors",
          redirect: "error",
          credentials: "omit",
          headers: {
            Authorization: "Bearer " + accessToken,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body && JSON.stringify(body),
        },
      );
      status = response.status;
      check(response.ok && response.headers.get("X-Request-Id"));
      return response;
    };
    step = 2;
    const [board] = await (await api("boards")).json();
    const prefix = "boards/" + board.id;
    step = 3;
    const first = await api(prefix + "/summary");
    check(
      first.headers.get("X-Board-Seq") === "0" && first.headers.get("ETag"),
    );
    const { columns } = await first.json();
    step = 4;
    await rendered(() => document.body.innerText.includes(columns[0].title));
    step = 5;
    const title = "WebView live card";
    const receipt = await (
      await api(prefix + "/commands", {
        commandId: "probe-add",
        action: {
          type: "ADD_CARD",
          columnId: columns[0].id,
          newCardId: "probe",
          title,
          at: 1,
        },
      })
    ).json();
    check(receipt.seq === 1);
    step = 6;
    const files = await api("cards/probe/attachments");
    check(files.headers.get("X-Attachment-Count") === "0");
    await files.json();
    step = 7;
    const gap = await api(prefix + "/commands?since=2");
    check(
      gap.headers.get("X-Delta-Resync") === "1" &&
        gap.headers.get("X-Board-Seq") === "1",
    );
    check((await gap.json()).length === 0);
    step = 8;
    const reset = await api(prefix + "/events?since=2&presence=0");
    check(reset.headers.get("X-Delta-Resync") === "1");
    check(reset.headers.get("X-Janosik-Aggregate-Revision") === "1");
    check(JSON.parse((await reset.text()).trim().slice(5)).type === "resync");
    step = 9;
    const current = await api(prefix + "/events?since=0&presence=0");
    check(current.headers.get("X-Board-Seq") === "1");
    const reader = current.body.getReader();
    const decoder = new TextDecoder();
    let frame = "";
    while (!frame.includes("\n\n")) {
      const part = await reader.read();
      check(!part.done);
      frame += decoder.decode(part.value, { stream: true });
    }
    const replay = JSON.parse(frame.split("\n\n")[0].slice(5));
    check(
      replay.commandId === "probe-add" &&
        replay.type === "command" &&
        replay.seq === 1 &&
        replay.action.boardId === board.id &&
        replay.action.type === "ADD_CARD" &&
        replay.touches.length > 0,
    );
    await reader.cancel();
    step = 10;
    await rendered(() =>
      Array.from(document.querySelectorAll('[data-testid="card-title"]')).some(
        (el) => el.textContent === title && el.getClientRects().length > 0,
      ),
    );
    check(window.__jdSmoke.stream === 2);
    await rendered(() =>
      document.querySelector('[data-testid="desktop-controls"]'),
    );
    if (window.__jdLifecycle) {
      step = null;
      window.__jdLifecycle();
      return;
    }
    // Exercise the real key form in a disposable profile. A secret may only
    // exist in the one-time view and in this test's local request header.
    step = 41;
    const find = (id) => document.querySelector('[data-testid="' + id + '"]');
    const click = async (id) => {
      await rendered(() => {
        const el = find(id);
        return el && !el.disabled && el.getClientRects().length > 0;
      });
      find(id).click();
    };
    await click("desktop-agents-toggle");
    await click("desktop-key-create");
    step = 42;
    await rendered(() => find("desktop-key-name"));
    const input = find("desktop-key-name");
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(input, "WebView client");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("desktop-key-submit");
    step = 43;
    await rendered(() => find("token-reveal"));
    const secret = find("token-reveal").textContent;
    check(/^jnk_[A-Za-z0-9_-]{43}$/u.test(secret));
    const read = async () => {
      const result = await fetch(
        "http://127.0.0.1:" + port + "/api/v1/boards",
        {
          mode: "cors",
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          headers: { Authorization: "Bearer " + secret },
        },
      );
      const data = await result.json();
      return { status: result.status, data };
    };
    const allowed = await read();
    check(
      allowed.status === 200 &&
        allowed.data.length === 1 &&
        allowed.data[0].id === board.id,
    );
    step = 44;
    await click("token-done");
    await rendered(() => !find("token-reveal") && find("desktop-key-row"));
    check(
      !document.body.textContent.includes(secret) &&
        !location.href.includes(secret),
    );
    const keys = await (await api("users/me/tokens")).json();
    check(
      keys.length === 1 &&
        keys[0].effectiveTokenScope === "observer" &&
        keys[0].boardId === board.id &&
        !JSON.stringify(keys).includes(secret),
    );
    step = 45;
    await click("desktop-key-revoke");
    step = 46;
    await click("desktop-key-confirm");
    step = 47;
    await rendered(
      () => !find("desktop-key-confirm") && !find("desktop-key-revoke"),
    );
    step = 48;
    const retired = await read();
    if (retired.status !== 401) {
      status = retired.status;
      check(false);
    }
    step = 0;
  } finally {
    if (step !== null) document.title = "JD-probe-" + step + "-" + status;
  }
})();
