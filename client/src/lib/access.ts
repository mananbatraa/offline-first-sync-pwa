import {
  KEY_RE,
  parseAccessResponse,
  parseKeysResponse,
  ROLES,
  WS_PROTOCOL,
  type KeysResponse,
  type Role,
} from '@ofs/core';
import type { ChangeChannel } from './channel.ts';
import type { LocalStore } from './local-store.ts';

/** The server refused the key: 401 not valid here, 403 role too low, 409 not possible now. */
export class AccessHttpError extends Error {
  override name = 'AccessHttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The HTTP side of private spaces. `key` is the caller's key, if it has one. */
export interface AccessApi {
  /** The role `key` has in the space: 'open' when the space is not private, null when the key does not open it. */
  role(key: string): Promise<Role | 'open' | null>;
  list(key: string): Promise<KeysResponse>;
  create(newKey: string, role: Role, label: string, key: string): Promise<void>;
  revoke(id: string, key: string): Promise<void>;
}

/** A new random key (256 bits, base64url). */
export function newSpaceKey(): string {
  const b64 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  return `ofsk_${b64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

/**
 * The key lives in the fragment (`/?space=team#key=...`), which browsers do not
 * send to servers, so it stays out of access logs and Referer headers.
 */
export function inviteLink(href: string, space: string, key: string): string {
  const url = new URL('/', href);
  url.searchParams.set('space', space);
  url.hash = `key=${key}`;
  return url.href;
}

/** The key in a link (or a bare key), or null. A link for another space does not count. */
export function keyFromInvite(text: string, space: string): string | null {
  const trimmed = text.trim();
  if (KEY_RE.test(trimmed)) return trimmed;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const key = new URLSearchParams(url.hash.slice(1)).get('key');
  if (!key || !KEY_RE.test(key)) return null;
  return (url.searchParams.get('space')?.toLowerCase() ?? space) === space ? key : null;
}

export function httpAccess(space: string, baseUrl = ''): AccessApi {
  const query = `space=${encodeURIComponent(space)}`;
  async function call(path: string, key: string, init: RequestInit = {}): Promise<unknown> {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      cache: 'no-store',
      headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${key}` },
    });
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) throw new AccessHttpError(res.status, body?.error ?? `${res.status} ${res.statusText}`);
    return body;
  }
  return {
    async role(key) {
      try {
        const res = parseAccessResponse(await call(`/api/access?${query}`, key));
        if (!res) throw new Error('unexpected response from the server');
        return res.role ?? 'open';
      } catch (err) {
        if (err instanceof AccessHttpError && err.status === 401) return null;
        throw err;
      }
    },
    async list(key) {
      const res = parseKeysResponse(await call(`/api/keys?${query}`, key));
      if (!res) throw new Error('unexpected response from the server');
      return res;
    },
    async create(newKey, role, label, key) {
      await call('/api/keys', key, { method: 'POST', body: JSON.stringify({ space, role, label, key: newKey }) });
    },
    async revoke(id, key) {
      await call(`/api/keys?${query}&id=${encodeURIComponent(id)}`, key, { method: 'DELETE' });
    },
  };
}

export type JoinResult = 'joined' | 'kept';

/**
 * This device's key for one space. The key is stored in IndexedDB next to the
 * data, where the service worker's background sync finds it too; other tabs
 * hear about a change over the channel.
 */
export class SpaceAccess {
  private key: string | null = null;
  private readonly unsubscribe: () => void;

  private constructor(
    readonly space: string,
    private readonly store: LocalStore,
    private readonly api: AccessApi,
    private readonly channel: ChangeChannel,
    private readonly source: string,
    /** Called when the key changed: the controller reconnects and syncs with it. */
    private readonly onChange: () => void,
  ) {
    this.unsubscribe = channel.subscribe((msg) => {
      if (msg.type === 'key' && msg.source !== source) void this.reload().then(onChange);
    });
  }

  static async open(
    space: string,
    store: LocalStore,
    api: AccessApi,
    channel: ChangeChannel,
    source: string,
    onChange: () => void,
  ): Promise<SpaceAccess> {
    const access = new SpaceAccess(space, store, api, channel, source, onChange);
    await access.reload();
    return access;
  }

  close(): void {
    this.unsubscribe();
  }

  private async reload(): Promise<void> {
    this.key = (await this.store.meta()).key ?? null;
  }

  private async use(key: string | null): Promise<void> {
    await this.store.setKey(key);
    this.key = key;
    this.onChange();
    this.channel.post({ type: 'key', source: this.source });
  }

  socketProtocols(): string[] {
    return this.key ? [WS_PROTOCOL, this.key] : [];
  }

  /** A link that gives another device the same access as this one. */
  ownLink(href: string): string | null {
    return this.key ? inviteLink(href, this.space, this.key) : null;
  }

  /**
   * Take the key from an invite. A device that already has a key keeps it unless
   * the new one allows more (or the old one stopped working), so an owner who
   * tries out the view-only link they just made does not lose the space.
   */
  async join(key: string): Promise<JoinResult> {
    if (key === this.key) {
      this.onChange(); // try again
      return 'joined';
    }
    if (this.key !== null) {
      const rank = (r: Role | 'open' | null) => (r === null || r === 'open' ? -1 : ROLES.indexOf(r));
      const [mine, theirs] = await Promise.all([this.api.role(this.key), this.api.role(key)]);
      if (theirs === null) throw new Error('This invite link is not valid any more.');
      if (rank(theirs) <= rank(mine)) return 'kept';
    }
    await this.use(key);
    return 'joined';
  }

  /**
   * Make an open space private, with this device as its owner. The key is saved
   * before the server hears of it: if the answer is lost, the space may already
   * be private, and this is the only copy of its key.
   */
  async makePrivate(label: string): Promise<void> {
    const previous = this.key;
    const key = newSpaceKey();
    await this.store.setKey(key);
    try {
      await this.api.create(key, 'owner', label, key);
    } catch (err) {
      // An answer from the server means it did not happen; a network error means we cannot know.
      if (err instanceof AccessHttpError && err.status < 500) {
        await this.store.setKey(previous);
        throw err;
      }
      await this.use(key);
      throw err;
    }
    await this.use(key);
  }

  /** Create a key for someone else and return the link to send them. */
  async invite(role: Role, label: string, href: string): Promise<string> {
    const key = newSpaceKey();
    await this.api.create(key, role, label, this.key ?? '');
    return inviteLink(href, this.space, key);
  }

  list(): Promise<KeysResponse> {
    return this.api.list(this.key ?? '');
  }

  revoke(id: string): Promise<void> {
    return this.api.revoke(id, this.key ?? '');
  }
}
