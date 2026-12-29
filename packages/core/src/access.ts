import { SPACE_RE } from './protocol.ts';

/**
 * Private spaces. A space is open (anyone who knows its name can use it) until
 * someone gives it an owner key; from then on every request needs a key.
 *
 * A key is a bearer capability: 256 random bits that carry one role. Clients
 * send it as `Authorization: Bearer <key>` and, because a browser cannot set
 * headers on a WebSocket, as a second subprotocol next to `WS_PROTOCOL`. It is
 * never part of a URL the server sees (invite links keep it in the fragment),
 * and the server stores only its SHA-256.
 */

/** Weakest first: each role can do everything the ones before it can. */
export const ROLES = ['viewer', 'editor', 'owner'] as const;
export type Role = (typeof ROLES)[number];

export const KEY_RE = /^ofsk_[A-Za-z0-9_-]{43}$/;
export const KEY_LABEL_MAX = 40;
export const MAX_KEYS_PER_SPACE = 100;
/** The subprotocol the server answers with; a key may be offered after it. */
export const WS_PROTOCOL = 'ofs';
/** Close code for a socket whose key was revoked, or whose space became private. */
export const WS_CLOSE_ACCESS = 4401;

export const isRole = (v: unknown): v is Role => ROLES.includes(v as Role);

export function roleAtLeast(role: Role, needed: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(needed);
}

/** What a key's holders are called ("Phone", "Anna"); null when valid. */
export function checkKeyLabel(label: string): string | null {
  if (label.trim() !== label) return 'must have no leading or trailing spaces';
  if ([...label].length > KEY_LABEL_MAX) return `must be at most ${KEY_LABEL_MAX} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(label)) return 'must not contain control characters';
  return null;
}

/** GET /api/access: what the caller may do. `role` is null in an open space. */
export interface AccessResponse {
  readonly space: string;
  readonly private: boolean;
  readonly role: Role | null;
}

/** A key as listed to owners: never the key itself. */
export interface SpaceKeyInfo {
  readonly id: string;
  readonly role: Role;
  readonly label: string;
  readonly createdAt: number;
}

/** GET /api/keys. `current` is the id of the key that asked (null for the admin token). */
export interface KeysResponse {
  readonly space: string;
  readonly current: string | null;
  readonly keys: readonly SpaceKeyInfo[];
}

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function parseAccessResponse(data: unknown): AccessResponse | null {
  const r = record(data);
  if (!r || typeof r.space !== 'string' || !SPACE_RE.test(r.space) || typeof r.private !== 'boolean') return null;
  if (r.private ? !isRole(r.role) : r.role !== null) return null;
  return { space: r.space, private: r.private, role: r.role as Role | null };
}

/** Malformed entries are dropped rather than failing the whole list. */
export function parseKeysResponse(data: unknown): KeysResponse | null {
  const r = record(data);
  if (!r || typeof r.space !== 'string' || !SPACE_RE.test(r.space) || !Array.isArray(r.keys)) return null;
  if (r.current !== null && typeof r.current !== 'string') return null;
  const keys: SpaceKeyInfo[] = [];
  for (const item of r.keys.slice(0, MAX_KEYS_PER_SPACE)) {
    const k = record(item);
    if (!k || typeof k.id !== 'string' || !isRole(k.role) || typeof k.label !== 'string') continue;
    if (typeof k.createdAt !== 'number' || !Number.isSafeInteger(k.createdAt)) continue;
    keys.push({ id: k.id, role: k.role, label: k.label, createdAt: k.createdAt });
  }
  return { space: r.space, current: r.current, keys };
}
