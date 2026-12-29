import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { DEFAULT_SPACE, KEY_LABEL_MAX, ROLES, type KeysResponse, type Role } from '@ofs/core';
import { keyFromInvite, type SpaceAccess } from '../lib/access.ts';

const CAN: Record<Role, string> = { viewer: 'can view', editor: 'can edit', owner: 'owner' };
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Shown while the server refuses this device: its data stays here, but nothing syncs. */
export function LockedBanner({ access, pending }: { access: SpaceAccess; pending: number }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const key = keyFromInvite(text, access.space);
    if (!key) {
      setError('That is not an invite link for this space.');
      return;
    }
    try {
      setError(null);
      await access.join(key);
    } catch (err) {
      setError(message(err));
    }
  }

  return (
    <section className="banner locked" role="status" data-testid="locked">
      <p>
        <strong>This space is private.</strong> This device has no valid key, so it is not syncing.
        {pending > 0 && ` Your ${pending} unsynced change${pending === 1 ? ' is' : 's are'} kept on this device.`} Open
        an invite link, or paste it here:
      </p>
      <form onSubmit={submit}>
        <input
          aria-label="Invite link"
          value={text}
          autoComplete="off"
          onChange={(e) => setText(e.target.value)}
          data-testid="unlock-input"
        />
        <button type="submit" disabled={!text.trim()} data-testid="unlock-submit">
          Unlock
        </button>
      </form>
      {error && (
        <p className="error" role="alert" data-testid="unlock-error">
          {error}
        </p>
      )}
    </section>
  );
}

/** Who can open this space: make it private, hand out links, revoke them. */
export function AccessPanel({
  access,
  role,
  deviceName,
  canReach,
}: {
  access: SpaceAccess;
  /** This device's role; null in an open space. */
  role: Role | null;
  deviceName: string | null;
  canReach: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<KeysResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('editor');
  const [link, setLink] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await access.list());
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, [access]);

  useEffect(() => {
    if (open && canReach && role === 'owner') void load();
  }, [open, canReach, role, load]);

  async function act(action: () => Promise<void>) {
    setBusy(true);
    try {
      setError(null);
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details
      className="devices access"
      data-testid="access"
      data-role={role ?? 'open'}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        Sharing
        <span className="hint">
          {' '}
          ·{' '}
          {role === null
            ? 'open to anyone who knows the space name'
            : `private, this device ${role === 'owner' ? 'is an owner' : CAN[role]}`}
        </span>
      </summary>
      {role === null &&
        (access.space === DEFAULT_SPACE ? (
          <p className="hint">
            This is the shared default space. Open the app with <code>?space=a-name</code> for one you can make private.
          </p>
        ) : (
          <>
            <p className="hint">
              A private space can only be opened with a link you hand out. Devices already using it will need one too.
            </p>
            <button
              type="button"
              disabled={busy || !canReach}
              onClick={() => void act(() => access.makePrivate(deviceName ?? 'First owner'))}
              data-testid="make-private"
            >
              Make this space private
            </button>
          </>
        ))}
      {role !== null && role !== 'owner' && <p className="hint">Only an owner can invite people or revoke links.</p>}
      {role === 'owner' && (
        <>
          <form
            className="invite"
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                setLink(await access.invite(inviteRole, label.trim(), location.href));
                setLabel('');
                await load();
              });
            }}
          >
            <input
              aria-label="Who the link is for"
              placeholder="Who is it for?"
              value={label}
              maxLength={KEY_LABEL_MAX}
              onChange={(e) => setLabel(e.target.value)}
              data-testid="invite-label"
            />
            <select
              aria-label="What the link allows"
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as Role)}
              data-testid="invite-role"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {CAN[r]}
                </option>
              ))}
            </select>
            <button type="submit" disabled={busy || !canReach} data-testid="invite-create">
              Create link
            </button>
          </form>
          <button
            type="button"
            className="link"
            onClick={() => setLink(access.ownLink(location.href))}
            data-testid="own-link"
          >
            Show this device&apos;s own link, to use on your other devices
          </button>
          {link && (
            <p>
              <input
                className="invite-link"
                aria-label="Link to share"
                readOnly
                value={link}
                onFocus={(e) => e.currentTarget.select()}
                data-testid="invite-link"
              />
              <span className="hint">
                Copy it now: the server keeps only a fingerprint of the key and cannot show it again.
              </span>
            </p>
          )}
          <ul>
            {(data?.keys ?? []).map((k) => (
              <li key={k.id} data-testid="key-row" data-label={k.label} data-role={k.role}>
                <strong>{k.label || 'Unnamed link'}</strong>
                <span className="device-detail">
                  {CAN[k.role]} · created {new Date(k.createdAt).toLocaleDateString()}
                </span>
                {k.id === data?.current ? (
                  <span className="hint">this device</span>
                ) : (
                  <button
                    type="button"
                    className="danger"
                    disabled={busy || !canReach}
                    onClick={() =>
                      void act(async () => {
                        await access.revoke(k.id);
                        await load();
                      })
                    }
                    data-testid="key-revoke"
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && (
        <p className="error" role="alert" data-testid="access-error">
          {error}
        </p>
      )}
    </details>
  );
}
