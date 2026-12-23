// Distinguish application startup, the real board subscription and a
// rendering failure. Only record stage numbers, never URLs, tokens or bodies.
(() => {
  const original = window.fetch;
  const probe = (window.__jdSmoke = {
    stream: 0,
    error: 0,
    reads: 0,
    complete: false,
    parsed: false,
    applied: false,
    routed: false,
    parse: JSON.parse,
  });
  JSON.parse = function (...args) {
    const data = probe.parse(...args);
    if (data?.commandId === "probe-add" && data.type === "command") {
      probe.parsed = true;
      const { action, issueKeys } = data;
      Object.defineProperties(data, {
        action: {
          get() {
            probe.routed = true;
            return action;
          },
        },
        issueKeys: {
          get() {
            probe.applied = true;
            return issueKeys;
          },
        },
      });
    }
    return data;
  };
  addEventListener("error", () => (probe.error = 1));
  addEventListener("unhandledrejection", () => (probe.error = 2));
  window.fetch = function (...args) {
    const request = original.apply(this, args);
    if (/\/events\?since=\d+&client=/.test(String(args[0]))) {
      probe.stream = 1;
      request.then(
        (response) => {
          probe.stream = response.ok ? 2 : 3;
          if (!response.body) return;
          const stream = response.body;
          const open = stream.getReader.bind(stream);
          stream.getReader = function (...options) {
            const reader = open(...options);
            const read = reader.read.bind(reader);
            const decoder = new TextDecoder();
            let prefix = "";
            reader.read = function () {
              probe.reads++;
              const next = read();
              next.then(
                (part) => {
                  if (!part.value || probe.complete) return;
                  prefix += decoder.decode(part.value, { stream: true });
                  probe.complete = prefix.includes("\n\n");
                  prefix = prefix.slice(-2);
                },
                () => {},
              );
              return next;
            };
            return reader;
          };
        },
        () => (probe.stream = 4),
      );
    }
    return request;
  };
})();
