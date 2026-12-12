const PROXY_STATUS = new Set([404, 413, 500, 502, 503, 504]);

export function proxyRecord({ requestId, status, asset }) {
  if (
    typeof requestId !== "string" ||
    !/^[a-f0-9]{32}$|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
      requestId,
    ) ||
    !PROXY_STATUS.has(status) ||
    (status === 404 && asset !== true)
  )
    return undefined;
  return {
    source: "proxy",
    event: asset ? "proxy.asset" : "proxy.gateway",
    code:
      status === 413
        ? "payload_too_large"
        : status === 504
          ? "gateway_timeout"
          : status === 404
            ? "asset_missing"
            : "gateway_failed",
    requestId,
    status,
    level: status >= 500 ? "error" : "warn",
  };
}
