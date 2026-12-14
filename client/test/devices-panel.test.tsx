// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DevicesResponse } from '@ofs/core';
import { DevicesPanel } from '../src/components/DevicesPanel.tsx';

const response = (pending: number): DevicesResponse => ({
  space: 'default',
  head: 9,
  serverTime: 10 * 3_600_000,
  devices: [
    {
      replica: 'tablet-1',
      firstSeenAt: 0,
      lastSeenAt: 7 * 3_600_000,
      cursor: 2,
      pending,
      needsSnapshot: false,
      pushed: 0,
      online: false,
    },
  ],
});

describe('DevicesPanel', () => {
  afterEach(cleanup);

  it('fetches only once opened, and shows unnamed devices by short id', async () => {
    const fetchDevices = vi.fn(async () => response(4));
    const user = userEvent.setup();
    render(<DevicesPanel fetchDevices={fetchDevices} replica="me" names={new Map()} refreshKey={1} canReach />);
    expect(fetchDevices).not.toHaveBeenCalled();
    await user.click(screen.getByText(/^Devices/));
    const row = await screen.findByTestId('device-row');
    expect(row.textContent).toContain('device tablet');
    expect(row.textContent).toContain('last synced 3 h ago');
    expect(row.textContent).toContain('4 changes to download');
    expect(row.textContent).toContain('0 changes sent');
    expect(screen.getByText(/^Devices \(1\)/)).toBeTruthy();
  });

  it('shows a fetch failure and recovers on the next refresh', async () => {
    const fetchDevices = vi
      .fn<() => Promise<DevicesResponse>>()
      .mockRejectedValueOnce(new Error('device list: 503 Service Unavailable'))
      .mockResolvedValue(response(0));
    const user = userEvent.setup();
    const { rerender } = render(
      <DevicesPanel fetchDevices={fetchDevices} replica="me" names={new Map()} refreshKey={1} canReach />,
    );
    await user.click(screen.getByText(/^Devices/));
    expect((await screen.findByTestId('devices-error')).textContent).toContain('503');
    rerender(<DevicesPanel fetchDevices={fetchDevices} replica="me" names={new Map()} refreshKey={2} canReach />);
    await waitFor(() => expect(screen.queryByTestId('devices-error')).toBeNull());
    expect(screen.getByTestId('device-backlog').textContent).toBe('up to date');
  });

  it('says so when nobody has synced yet', async () => {
    const user = userEvent.setup();
    render(
      <DevicesPanel
        fetchDevices={async () => ({ space: 'default', head: 0, serverTime: 0, devices: [] })}
        replica="me"
        names={new Map()}
        refreshKey={1}
        canReach
      />,
    );
    await user.click(screen.getByText(/^Devices/));
    await screen.findByText('No device has synced in this space yet.');
  });
});
