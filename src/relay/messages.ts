/** What a relay and the devices agree on. Kept the same in `src/relay/` and in `relay/src/`. */
export const RELAY_VERSION = 1;
/** The largest message a room passes on. */
export const MAX_MESSAGE = 2 * 1024 * 1024;
/** Devices that can be in one room at once. */
export const MAX_DEVICES = 8;
/** Why a room closes a connection. */
export const CLOSE = { tooLarge: 1009, full: 4001, tooFast: 4002 } as const;
/** Text a room sends. What devices send each other is binary, which a room passes on unread. */
export type RoomMessage = { type: "room"; version: number; peers: number };
/** `id` is 32 hex letters. */
export const roomPath = (id: string) => `/room/${id}`;
