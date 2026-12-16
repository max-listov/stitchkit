/**
 * Who holds which place in the room.
 *
 * A one-time invitation is spent on the server before the browser learns about it, so a lost
 * acknowledgement would lock the guest out. The client therefore sends a secret of its own — the
 * attempt — with the invitation: the same pair returns the same seat, and a copied link without
 * that secret does not. The place waits for a dropped participant for `reserveMs`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Presence, Role } from './room-contract';

export interface Seat {
  readonly role: Role;
  /** A digest: the store, its dumps and its logs never hold the secret. */
  readonly attempt: Buffer;
  connection: string | undefined;
}

/** What has to outlive a restart. A real application keeps it in its database. */
export interface SeatStore {
  readonly invitations: Map<string, { role: Role; state: 'open' | 'spent' | 'revoked' }>;
  readonly seats: Map<string, Seat>;
}

export type SeatRefusal = 'invitation-invalid' | 'invitation-used' | 'expired';

export interface RoomSeats {
  take(
    invitation: string,
    attempt: string,
    connection: string,
  ): { readonly role: Role } | { readonly refused: SeatRefusal };
  /** The role of a seat this connection holds now; an older socket of the seat holds nothing. */
  holder(connection: string): Role | undefined;
  drop(connection: string): void;
  leave(connection: string): void;
  revoke(invitation: string): void;
  presence(): Record<Role, Presence>;
  close(): void;
}

const digest = (attempt: string): Buffer => createHash('sha256').update(attempt).digest();

export function createRoomSeats(options: {
  readonly store: SeatStore;
  readonly reserveMs: number;
  readonly onPresence: (role: Role, state: Presence) => void;
}): RoomSeats {
  const { store, reserveMs, onPresence } = options;
  const holds = new Map<string, ReturnType<typeof setTimeout>>();

  const release = (invitation: string): void => {
    clearTimeout(holds.get(invitation));
    holds.delete(invitation);
    const seat = store.seats.get(invitation);
    if (!seat) return;
    store.seats.delete(invitation);
    onPresence(seat.role, 'gone');
  };
  const hold = (invitation: string, seat: Seat): void => {
    seat.connection = undefined;
    holds.set(
      invitation,
      setTimeout(() => release(invitation), reserveMs),
    );
  };
  const held = (connection: string) =>
    [...store.seats].find(([, seat]) => seat.connection === connection);

  // After a restart every connection id in the store names a socket of the previous process.
  for (const [invitation, seat] of store.seats) hold(invitation, seat);

  return {
    take(invitation, attempt, connection) {
      const known = store.invitations.get(invitation);
      if (!known || known.state === 'revoked') return { refused: 'invitation-invalid' };
      const seat = store.seats.get(invitation);
      if (!seat) {
        if (known.state === 'spent') return { refused: 'expired' };
        known.state = 'spent';
        store.seats.set(invitation, {
          role: known.role,
          attempt: digest(attempt),
          connection,
        });
        onPresence(known.role, 'here');
        return { role: known.role };
      }
      if (!timingSafeEqual(seat.attempt, digest(attempt))) {
        return { refused: 'invitation-used' };
      }
      clearTimeout(holds.get(invitation));
      holds.delete(invitation);
      const returned = seat.connection === undefined;
      seat.connection = connection;
      if (returned) onPresence(seat.role, 'here');
      return { role: seat.role };
    },
    holder: (connection) => held(connection)?.[1].role,
    drop(connection) {
      const found = held(connection);
      // The socket the seat has already left: its late disconnect must not evict the new one.
      if (!found) return;
      hold(...found);
      onPresence(found[1].role, 'away');
    },
    leave(connection) {
      const found = held(connection);
      if (found) release(found[0]);
    },
    revoke(invitation) {
      const known = store.invitations.get(invitation);
      if (known) known.state = 'revoked';
      release(invitation);
    },
    presence() {
      const state: Record<Role, Presence> = { host: 'gone', guest: 'gone' };
      for (const seat of store.seats.values()) {
        state[seat.role] = seat.connection === undefined ? 'away' : 'here';
      }
      return state;
    },
    close() {
      for (const timer of holds.values()) clearTimeout(timer);
      holds.clear();
    },
  };
}
