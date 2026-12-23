// Distinguish application startup, the real board subscription and a
// rendering failure. Only record stage numbers, never URLs, tokens or bodies.
(() => {
  const original = window.fetch;
  const probe = (window.__jdSmoke = {
    stream: 0,
    error: 0,
    readers: 0,
    received: false,
    bytes: false,
    summary: false,
  });
  addEventListener("error", () => (probe.error = 1));
  addEventListener("unhandledrejection", () => (probe.error = 2));
  window.fetch = function (...args) {
    const request = original.apply(this, args);
    if (/\/summary(?:\?|$)/.test(String(args[0]))) {
      request.then(
        (response) => {
          if (response.headers.get("X-Board-Seq") === "1") probe.summary = true;
        },
        () => {},
      );
    }
    if (/\/events\?since=\d+&client=/.test(String(args[0]))) {
      probe.stream = 1;
      request.then(
        (response) => {
          probe.stream = response.ok ? 2 : 3;
          if (!response.body) return;
          const stream = response.body;
          const open = stream.getReader.bind(stream);
          stream.getReader = function (...options) {
            probe.readers++;
            const reader = open(...options);
            const read = reader.read.bind(reader);
            const decoder = new TextDecoder();
            let prefix = "";
            reader.read = function () {
              const next = read();
              next.then(
                (part) => {
                  if (!part.value || probe.received) return;
                  probe.bytes = true;
                  prefix += decoder.decode(part.value, { stream: true });
                  probe.received = prefix.includes('"probe-add"');
                  prefix = prefix.slice(-16);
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
