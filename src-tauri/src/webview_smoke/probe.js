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
      const { reads, complete, parsed, routed, applied } = window.__jdSmoke;
      if (stream === 2) {
        step =
          50 +
          Math.min(reads, 3) +
          4 * Number(complete) +
          8 * Number(parsed) +
          16 * Number(routed) +
          32 * Number(applied);
      }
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
    const replay = window.__jdSmoke.parse(frame.split("\n\n")[0].slice(5));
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
    const hasCard = () =>
      Array.from(document.querySelectorAll('[data-testid="card-title"]')).some(
        (el) => el.textContent === title && el.getClientRects().length > 0,
      );
    try {
      await rendered(hasCard);
    } catch (reason) {
      await api(prefix + "/commands", {
        commandId: "probe-check",
        action: { type: "RENAME_BOARD", title: "Second writer", at: 2 },
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (hasCard()) step += 120;
      throw reason;
    }
    step = 41;
    check(window.__jdSmoke.stream === 2);
    step = 42;
    check(window.__jdSmoke.parsed);
    step = 0;
  } finally {
    document.title = "JD-probe-" + step + "-" + status;
  }
})();
