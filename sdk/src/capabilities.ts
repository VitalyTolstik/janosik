/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 4,
  boardCommands: 5,
  provisioning: 2,
  directOperations: 8,
  policyErrors: 1,
  policyAudits: 1,
} as const);
