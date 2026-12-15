/** A host may require only operations that the runtime advertises. */
export const capabilities = Object.freeze({
  protocol: 1,
  addCard: 1,
} as const);
