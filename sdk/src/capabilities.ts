/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 3,
  boardCommands: 1,
  provisioning: 1,
} as const);
