// Desktop has no diagnostics collector, support codes or reporting endpoint.
export function recordBrowserIncident() {}
export function failureRequestId() {}
export function failureDiagnostics() {
  return {};
}
export function timeoutDiagnostics() {
  return {};
}
export function unavailableDiagnostics() {
  return {};
}
export function missingServiceCode() {}
export function reloadAfterRecovery() {
  window.location.reload();
}
