/**
 * Cross-surface signal for pending invitations (INBOX-05).
 *
 * The bell, `/inbox` page and the board switcher each own their invitation
 * list: they can be mounted together (the phone sheet sits over the page, the
 * header bell sits above `/inbox`) and must agree after accept/decline without
 * waiting for the 30 s poll. The emitter is identified by a stable object, so
 * a surface that already applied its authoritative result does not refetch
 * it. The answered id lets the other surfaces drop the card before their
 * refetch lands.
 */
export interface InvitationsChanged {
  source: object;
  removedId?: string;
}

type InvitationsChangedListener = (change: InvitationsChanged) => void;

const listeners = new Set<InvitationsChangedListener>();

export function announceInvitationsChanged(
  source: object,
  removedId?: string,
): void {
  const change: InvitationsChanged = { source, removedId };
  for (const listener of [...listeners]) listener(change);
}

export function onInvitationsChanged(
  source: object,
  listener: (removedId: string | undefined) => void,
): () => void {
  const wrapped: InvitationsChangedListener = (change) => {
    if (change.source !== source) listener(change.removedId);
  };
  listeners.add(wrapped);
  return () => {
    listeners.delete(wrapped);
  };
}
