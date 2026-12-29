import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_SPACE, KEY_RE, MAX_KEYS_PER_SPACE, roleAtLeast, type Role, type SpaceKeyInfo } from '@ofs/core';
import type { OpStore } from './store-types.ts';

/** Why a request was turned away: 401 no usable key, 403 a key without the needed role, 409 not possible now. */
export class AccessError extends Error {
  override name = 'AccessError';
  constructor(
    readonly status: 401 | 403 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface Caller {
  /** Null in an open space, where everyone can read and write. */
  readonly role: Role | null;
  /** The key used; null in an open space and for the admin token. */
  readonly keyId: string | null;
}

export interface CreateKey {
  readonly space: string;
  readonly role: Role;
  readonly label: string;
  /** Chosen by the client so it can store the key before asking; generated here when absent. */
  readonly key?: string | undefined;
}

/**
 * Who may do what in a space. Keys are 256 random bits, so a plain SHA-256 is
 * enough to store them (there is nothing to guess), and looking one up by its
 * hash leaks nothing useful through timing.
 */
export class AccessControl {
  constructor(
    private readonly store: OpStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** The caller's access to `space`, or an AccessError when it is below `needed`. */
  check(space: string, key: string | null, needed: Role, admin = false): Caller {
    if (!this.store.isPrivate(space)) return { role: null, keyId: null };
    if (admin) return { role: 'owner', keyId: null };
    const found = key !== null && KEY_RE.test(key) ? this.store.findKey(space, hashKey(key)) : null;
    if (!found) {
      throw new AccessError(401, key ? 'this key does not open this space' : 'this space is private: a key is needed');
    }
    if (!roleAtLeast(found.role, needed))
      throw new AccessError(403, `${needed} access needed, this key is ${found.role}`);
    return { role: found.role, keyId: found.id };
  }

  /**
   * Add a key. The first key of an open space must be an owner key and makes the
   * space private. Repeating a request with the same key returns the same entry,
   * so a client that lost the response can simply ask again.
   */
  create(
    req: CreateKey,
    callerKey: string | null,
    admin = false,
  ): { key: string; info: SpaceKeyInfo; claimed: boolean } {
    const { space, role, label } = req;
    this.check(space, callerKey, 'owner', admin);
    const claimed = !this.store.isPrivate(space);
    if (claimed && role !== 'owner') {
      throw new AccessError(409, 'the space is open: create an owner key first to make it private');
    }
    if (claimed && space === DEFAULT_SPACE && !admin) {
      // Everyone who opens the app without ?space= lands here; one visitor must not lock out the rest.
      throw new AccessError(409, 'the default space can only be made private with the admin token');
    }
    const key = req.key ?? `ofsk_${randomBytes(32).toString('base64url')}`;
    const hash = hashKey(key);
    const existing = this.store.findKey(space, hash);
    if (existing) {
      if (existing.role !== role) throw new AccessError(409, `this key already exists as ${existing.role}`);
      return { key, info: existing, claimed: false };
    }
    if (this.store.keys(space).length >= MAX_KEYS_PER_SPACE) {
      throw new AccessError(409, `a space can have at most ${MAX_KEYS_PER_SPACE} keys: revoke one first`);
    }
    const info: SpaceKeyInfo = { id: randomBytes(8).toString('hex'), role, label, createdAt: this.now() };
    this.store.addKey(space, hash, info);
    return { key, info, claimed };
  }

  /** Revoke a key (caller already checked). False if there is no such key. */
  revoke(space: string, id: string): boolean {
    const keys = this.store.keys(space);
    const target = keys.find((k) => k.id === id);
    if (!target) return false;
    if (target.role === 'owner' && keys.filter((k) => k.role === 'owner').length === 1) {
      throw new AccessError(409, 'the last owner key cannot be revoked: nobody could manage the space');
    }
    return this.store.removeKey(space, id);
  }
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}
