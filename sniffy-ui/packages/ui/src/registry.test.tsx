import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConnectionRegistry, SniffyClient } from '@sniffy/api';
import { Profiler } from 'react';
import { ConnectionRegistryPanel } from './registry';

const registry = (status: number): ConnectionRegistry => ({
  persistent: false,
  sockets: [{ host: 'example.test', port: 443, status }],
  dataSources: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function client(overrides: Partial<SniffyClient> = {}): SniffyClient {
  return {
    baseUrl: 'http://localhost/',
    getRegistry: vi.fn().mockResolvedValue(registry(0)),
    getRequestDetails: vi.fn(),
    setSocket: vi.fn().mockResolvedValue(undefined),
    setDataSource: vi.fn().mockResolvedValue(undefined),
    setPersistent: vi.fn().mockResolvedValue(undefined),
    getTopSql: vi.fn(),
    resetTopSql: vi.fn(),
    ...overrides,
  };
}

describe('connection registry controls', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps the last table visible while refresh is pending and after refresh failure', async () => {
    const refresh = deferred<ConnectionRegistry>();
    const getRegistry = vi
      .fn<SniffyClient['getRegistry']>()
      .mockResolvedValueOnce(registry(0))
      .mockReturnValueOnce(refresh.promise);
    render(<ConnectionRegistryPanel client={client({ getRegistry })} />);
    await screen.findByRole('table', { name: 'Socket connections' });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getByRole('table', { name: 'Socket connections' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Refreshing…' })).toBeVisible();
    refresh.reject(new Error('refresh failed'));

    expect(await screen.findByRole('alert')).toHaveTextContent('refresh failed');
    expect(screen.getByRole('table', { name: 'Socket connections' })).toBeVisible();
  });

  it('reloads authoritative row state and surfaces an error after a rejected mutation', async () => {
    const write = deferred<void>();
    const getRegistry = vi
      .fn<SniffyClient['getRegistry']>()
      .mockResolvedValueOnce(registry(0))
      .mockResolvedValueOnce(registry(0));
    const setSocket = vi.fn<SniffyClient['setSocket']>().mockReturnValue(write.promise);
    render(<ConnectionRegistryPanel client={client({ getRegistry, setSocket })} />);
    const socketSwitch = await screen.findByRole('switch', {
      name: 'Enable example.test:443 socket',
    });

    fireEvent.click(socketSwitch);
    expect(socketSwitch).not.toBeChecked();
    write.reject(new Error('write failed'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'write failed. Server state was reloaded.',
    );
    await waitFor(() => expect(socketSwitch).toBeChecked());
    expect(getRegistry).toHaveBeenCalledTimes(2);
  });

  it('preserves the first socket interaction before mount passive effects run', async () => {
    const write = deferred<void>();
    const getRegistry = vi
      .fn<SniffyClient['getRegistry']>()
      .mockResolvedValueOnce(registry(0))
      .mockResolvedValueOnce(registry(0));
    const setSocket = vi.fn<SniffyClient['setSocket']>().mockReturnValue(write.promise);
    let clicked = false;
    // The commit hook exposes the row before its passive effects have run, without a timing delay.
    const onRender = () => {
      const socketSwitch = screen.queryByRole('switch', { name: 'Enable example.test:443 socket' });
      if (!clicked && socketSwitch) {
        clicked = true;
        socketSwitch.click();
      }
    };
    await act(async () => {
      render(
        <Profiler id="registry" onRender={onRender}>
          <ConnectionRegistryPanel client={client({ getRegistry, setSocket })} />
        </Profiler>,
      );
    });
    const socketSwitch = screen.getByRole('switch', { name: 'Enable example.test:443 socket' });
    expect(clicked).toBe(true);
    expect(setSocket).toHaveBeenCalledExactlyOnceWith(registry(0).sockets[0], -1);
    expect(socketSwitch).not.toBeChecked();
    expect(socketSwitch.closest('td')).toHaveAttribute('data-pending', 'true');
    expect(getRegistry).toHaveBeenCalledTimes(1);

    await act(async () => write.reject(new Error('write failed')));
    expect(screen.getByRole('alert')).toHaveTextContent('write failed. Server state was reloaded.');
    expect(socketSwitch).toBeChecked();
    expect(socketSwitch.closest('td')).toHaveAttribute('data-pending', 'false');
    expect(getRegistry).toHaveBeenCalledTimes(2);
    expect(setSocket).toHaveBeenCalledTimes(1);
  });

  it('debounces rapid delays and serializes a newer intent behind an in-flight write', async () => {
    const firstWrite = deferred<void>();
    const setSocket = vi
      .fn<SniffyClient['setSocket']>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(undefined);
    render(<ConnectionRegistryPanel client={client({ setSocket })} />);
    const increment = await screen.findByRole('button', {
      name: 'Increase example.test:443 socket delay',
    });
    vi.useFakeTimers();

    act(() => {
      fireEvent.click(increment);
      fireEvent.click(increment);
    });
    await act(async () => vi.advanceTimersByTime(250));
    expect(setSocket).toHaveBeenCalledTimes(1);
    expect(setSocket).toHaveBeenLastCalledWith(expect.anything(), 2);

    act(() => {
      fireEvent.click(increment);
      fireEvent.click(increment);
    });
    await act(async () => vi.advanceTimersByTime(250));
    expect(setSocket).toHaveBeenCalledTimes(1);
    firstWrite.resolve();
    await act(async () => Promise.resolve());
    expect(setSocket).toHaveBeenCalledTimes(2);
    expect(setSocket).toHaveBeenLastCalledWith(expect.anything(), 4);
  });

  it('uses one coherent table shell and fixed per-row status slots', async () => {
    const getRegistry = vi.fn().mockResolvedValue({
      ...registry(0),
      dataSources: [{ url: 'jdbc:test', userName: 'sa', status: -1 }],
    });
    render(<ConnectionRegistryPanel client={client({ getRegistry })} />);
    const dataSources = await screen.findByRole('table', { name: 'Database connections' });
    const sockets = screen.getByRole('table', { name: 'Socket connections' });

    expect(dataSources.closest('.overflow-hidden')).toBe(sockets.closest('.overflow-hidden'));
    for (const table of [dataSources, sockets]) {
      expect(table).toHaveClass('[&_td]:h-14', '[&_th]:bg-surface-raised');
    }
    expect(document.querySelectorAll('[data-kind="idle"].w-28')).toHaveLength(2);
  });
});
