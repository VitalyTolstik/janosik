/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 4,
  boardCommands: 1,
  provisioning: 1,
  directOperations: 1,
} as const);
