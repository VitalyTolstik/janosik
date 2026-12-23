// Distinguish application startup, the real board subscription and a
// rendering failure. Only record stage numbers, never URLs, tokens or bodies.
(() => {
  const original = window.fetch;
  const probe = (window.__jdSmoke = { stream: 0, error: 0 });
  addEventListener("error", () => (probe.error = 1));
  addEventListener("unhandledrejection", () => (probe.error = 2));
  window.fetch = function (...args) {
    const request = original.apply(this, args);
    if (/\/events\?since=\d+&client=/.test(String(args[0]))) {
      probe.stream = 1;
      request.then(
        (response) => (probe.stream = response.ok ? 2 : 3),
        () => (probe.stream = 4),
      );
    }
    return request;
  };
})();
