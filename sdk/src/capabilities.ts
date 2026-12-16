/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 4,
  boardCommands: 3,
  provisioning: 2,
  directOperations: 2,
} as const);
