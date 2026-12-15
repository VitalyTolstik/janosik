/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 2,
  boardCommands: 1,
} as const);
