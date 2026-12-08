import { beforeEach, describe, expect, it, vi } from 'vitest';

// react-native-ble-plx is a native module, so it is replaced by a fake manager that behaves
// like the iOS implementation: the disconnection event carries no error, a monitor reports an
// error when the link goes away, and cancelDeviceConnection aborts a pending connect.
const mocks = vi.hoisted(() => {
  class FakeBleError extends Error {
    constructor(
      message: string,
      readonly reason: string | null = null,
    ) {
      super(message);
    }
  }
  return { FakeBleError, manager: null as object | null };
});

vi.mock('react-native-ble-plx', () => ({
  BleError: mocks.FakeBleError,
  BleManager: class {
    constructor() {
      // A constructor may return another object: hand out the test's fake manager.
      return mocks.manager ?? {};
    }
  },
}));

const SERVICE = '0000fff0-0000-1000-8000-00805f9b34fb';
const NOTIFY = '0000fff1-0000-1000-8000-00805f9b34fb';
const WRITE = '0000fff2-0000-1000-8000-00805f9b34fb';

type MonitorListener = (error: Error | null, characteristic: { value: string } | null) => void;

class FakeManager {
  state = 'PoweredOn';
  /** 'ok', 'hang' (until cancelled), or an error to reject with. */
  connectResult: 'ok' | 'hang' | Error = 'ok';
  /** If set, turning notifications on fails with it. */
  notifyError: Error | null = null;
  connected = false;
  notifying = false;
  readonly cancelCalls: string[] = [];
  readonly written: string[] = [];
  private readonly stateListeners = new Set<(state: string) => void>();
  private readonly disconnectListeners = new Set<(error: Error | null) => void>();
  private monitor: MonitorListener | null = null;
  private rejectConnect: ((error: Error) => void) | null = null;

  onStateChange(listener: (state: string) => void, emitCurrentState?: boolean) {
    this.stateListeners.add(listener);
    if (emitCurrentState) void Promise.resolve().then(() => listener(this.state));
    return { remove: () => this.stateListeners.delete(listener) };
  }

  setState(state: string): void {
    this.state = state;
    for (const listener of [...this.stateListeners]) listener(state);
  }

  connectToDevice(id: string): Promise<{ id: string }> {
    if (this.connectResult === 'hang') {
      return new Promise((_, reject) => {
        this.rejectConnect = reject;
      });
    }
    if (this.connectResult instanceof Error) return Promise.reject(this.connectResult);
    this.connected = true;
    return Promise.resolve({ id });
  }

  async cancelDeviceConnection(id: string): Promise<void> {
    this.cancelCalls.push(id);
    if (this.rejectConnect) {
      this.rejectConnect(new mocks.FakeBleError('Operation was cancelled'));
      this.rejectConnect = null;
      return;
    }
    if (!this.connected) throw new mocks.FakeBleError('Device is not connected');
    this.dropLink(new mocks.FakeBleError('Operation was cancelled'));
  }

  /** If set, discovery waits for it (to cancel a connect in the middle). */
  discoverGate: Promise<void> | null = null;

  async discoverAllServicesAndCharacteristicsForDevice(): Promise<void> {
    if (this.discoverGate) await this.discoverGate;
  }

  async servicesForDevice() {
    return [{ uuid: SERVICE }];
  }

  async characteristicsForDevice() {
    const base = { isIndicatable: false, isNotifying: this.notifying };
    return [
      {
        ...base,
        uuid: NOTIFY,
        isNotifiable: true,
        isWritableWithResponse: false,
        isWritableWithoutResponse: false,
      },
      {
        ...base,
        uuid: WRITE,
        isNotifiable: false,
        isWritableWithResponse: true,
        isWritableWithoutResponse: true,
      },
    ];
  }

  onDeviceDisconnected(_id: string, listener: (error: Error | null) => void) {
    this.disconnectListeners.add(listener);
    return { remove: () => this.disconnectListeners.delete(listener) };
  }

  monitorCharacteristicForDevice(
    _id: string,
    _service: string,
    _uuid: string,
    listener: MonitorListener,
  ) {
    this.monitor = listener;
    queueMicrotask(() => {
      if (this.notifyError) listener(this.notifyError, null);
      else this.notifying = true;
    });
    return {
      remove: () => {
        this.monitor = null;
      },
    };
  }

  async writeCharacteristicWithoutResponseForDevice(...args: string[]): Promise<void> {
    this.written.push(atob(args[3]));
  }

  async writeCharacteristicWithResponseForDevice(...args: string[]): Promise<void> {
    this.written.push(atob(args[3]));
  }

  /** The adapter sends text (as a notification). */
  send(text: string): void {
    this.monitor?.(null, { value: btoa(text) });
  }

  /** The link goes away, like iOS reports it: monitor error, then a disconnect without error. */
  dropLink(monitorError: Error = new mocks.FakeBleError('Peripheral disconnected')): void {
    this.connected = false;
    this.notifying = false;
    queueMicrotask(() => {
      this.monitor?.(monitorError, null);
      for (const listener of [...this.disconnectListeners]) listener(null);
    });
  }
}

let manager: FakeManager;

async function loadBle() {
  return import('./ble');
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetModules(); // ble.ts keeps one BleManager per module: start fresh
  manager = new FakeManager();
  mocks.manager = manager;
});

describe('BleTransport connect', () => {
  it('connects, picks the characteristics, and carries text both ways', async () => {
    const { BleTransport } = await loadBle();
    const log: string[] = [];
    const transport = new BleTransport('dev-1', { log: (text) => log.push(text) });
    const chunks: string[] = [];
    transport.onData((chunk) => chunks.push(chunk));

    await transport.connect();
    expect(transport.isConnected).toBe(true);
    expect(log).toContain('BLE: service FFF0: FFF1 [notify], FFF2 [write-no-resp+write]');

    await transport.write('ATZ\r');
    expect(manager.written).toEqual(['ATZ\r']);
    manager.send('ELM327 v1.5\r\r>');
    expect(chunks).toEqual(['ELM327 v1.5\r\r>']);
  });

  it('fails with a clear message when Bluetooth is off', async () => {
    const { BleTransport } = await loadBle();
    manager.state = 'PoweredOff';
    await expect(new BleTransport('dev-1').connect()).rejects.toThrow('Bluetooth is off');
    expect(manager.cancelCalls).toEqual([]);
  });

  it('times out when the adapter does not answer', async () => {
    const { BleTransport } = await loadBle();
    manager.connectResult = 'hang';
    const transport = new BleTransport('dev-1', { connectTimeoutMs: 30 });
    await expect(transport.connect()).rejects.toThrow('did not answer within');
    expect(transport.isConnected).toBe(false);
  });

  it('fails with the real reason when notifications cannot be turned on', async () => {
    const { BleTransport } = await loadBle();
    manager.notifyError = new mocks.FakeBleError('Insufficient encryption', 'pairing required');
    const transport = new BleTransport('dev-1');
    await expect(transport.connect()).rejects.toThrow(
      'Could not enable notifications on FFF1: Insufficient encryption (pairing required)',
    );
    expect(transport.isConnected).toBe(false);
  });
});

describe('BleTransport cancel', () => {
  it('disconnect() during connect aborts it', async () => {
    const { BleTransport } = await loadBle();
    manager.connectResult = 'hang';
    const transport = new BleTransport('dev-1');
    const connecting = transport.connect();
    const rejected = expect(connecting).rejects.toThrow();
    await flush();

    await transport.disconnect();
    await rejected;
    expect(manager.cancelCalls).toContain('dev-1');
    expect(transport.isConnected).toBe(false);
  });

  it('cancelling while still waiting for Bluetooth never touches the device', async () => {
    const { BleTransport } = await loadBle();
    manager.state = 'Unknown'; // e.g. the permission prompt is still open
    const transport = new BleTransport('dev-1');
    const connecting = transport.connect();
    const rejected = expect(connecting).rejects.toThrow('Connection cancelled');
    await flush();

    await transport.disconnect();
    await rejected;
    // Another attempt may be connecting to this device: it must not be cancelled.
    expect(manager.cancelCalls).toEqual([]);
  });
});

describe('BleTransport cancel then reconnect', () => {
  it('disconnect() resolves only after connect() unwound, and never hits the next attempt', async () => {
    const { BleTransport } = await loadBle();
    let releaseDiscovery: () => void = () => {};
    manager.discoverGate = new Promise((resolve) => {
      releaseDiscovery = resolve;
    });
    const first = new BleTransport('dev-1');
    const firstConnect = first.connect();
    const firstRejected = expect(firstConnect).rejects.toThrow();
    await flush(); // connected, now in discovery

    let disconnected = false;
    const disconnecting = first.disconnect().then(() => {
      disconnected = true;
    });
    await flush();
    expect(disconnected).toBe(false); // connect() has not unwound yet

    releaseDiscovery();
    await disconnecting;
    await firstRejected;
    expect(manager.cancelCalls).toEqual(['dev-1']); // only disconnect()'s own cancel

    manager.discoverGate = null;
    const second = new BleTransport('dev-1');
    await second.connect();
    await flush();
    expect(second.isConnected).toBe(true);
    expect(manager.cancelCalls).toEqual(['dev-1']); // nothing cancelled the new connection
  });
});

describe('BleTransport close', () => {
  it('reports a dropped link exactly once', async () => {
    const { BleTransport } = await loadBle();
    const transport = new BleTransport('dev-1');
    await transport.connect();
    const onClose = vi.fn();
    transport.onClose(onClose);

    manager.dropLink();
    await flush();

    expect(onClose).toHaveBeenCalledTimes(1);
    const error = onClose.mock.calls[0][0] as Error;
    expect(error.message).toMatch(/Notifications stopped: Peripheral disconnected|disconnected/);
    expect(transport.isConnected).toBe(false);
    await expect(transport.write('ATZ\r')).rejects.toThrow('Not connected');
  });

  it('keeps the first notification error, not the follow-up "cancelled"', async () => {
    const { BleTransport } = await loadBle();
    const transport = new BleTransport('dev-1');
    await transport.connect();
    const onClose = vi.fn();
    transport.onClose(onClose);

    // The adapter stops notifying; ble.ts then cancels the link, which reports "cancelled".
    manager.send = () => {};
    const monitor = (manager as unknown as { monitor: MonitorListener }).monitor;
    monitor(new mocks.FakeBleError('Characteristic notify failed'), null);
    await flush();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect((onClose.mock.calls[0][0] as Error).message).toBe(
      'Notifications stopped: Characteristic notify failed',
    );
  });

  it('disconnect() closes once without an error and can be called twice', async () => {
    const { BleTransport } = await loadBle();
    const transport = new BleTransport('dev-1');
    await transport.connect();
    const onClose = vi.fn();
    transport.onClose(onClose);

    await transport.disconnect();
    await transport.disconnect();
    await flush();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(undefined);
    expect(transport.isConnected).toBe(false);
  });
});
