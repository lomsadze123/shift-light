import { BleError, BleManager, type Subscription } from 'react-native-ble-plx';

import type { Transport } from '../core/transport';
import {
  base64ToText,
  type CharacteristicChoice,
  type CharacteristicInfo,
  type CharacteristicRef,
  type ScannedDevice,
  selectCharacteristics,
  shortUuid,
  splitForBle,
  textToBase64,
} from './bleHelpers';

let sharedManager: BleManager | null = null;

/**
 * One BleManager for the whole app, as the library recommends. It is created on first use, and
 * that is the moment iOS shows the Bluetooth permission prompt.
 */
function getBleManager(): BleManager {
  sharedManager ??= new BleManager();
  return sharedManager;
}

const STATE_ERRORS: Record<string, string> = {
  PoweredOff: 'Bluetooth is off. Turn it on in Control Center.',
  Unauthorized: 'Bluetooth access is not allowed. Settings → shift-light → Bluetooth.',
  Unsupported: 'This phone does not support Bluetooth LE.',
};

function describeBleError(error: BleError): string {
  return error.reason && error.reason !== error.message
    ? `${error.message} (${error.reason})`
    : error.message;
}

function toError(error: unknown): Error {
  if (error instanceof BleError) return new Error(describeBleError(error));
  return error instanceof Error ? error : new Error(String(error));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutError: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Resolves once Bluetooth is on. "Unknown" and "Resetting" are passing states (the first time,
 * "Unknown" lasts until the permission prompt is answered), so they are waited out. `cancel()`
 * rejects it at once and stops listening.
 */
function waitForBluetooth(
  manager: BleManager,
  timeoutMs = 30_000,
): { ready: Promise<void>; cancel: () => void } {
  let finish: (error?: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    let done = false;
    let subscription: Subscription | null = null;
    finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      subscription?.remove();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('Bluetooth did not become ready')), timeoutMs);
    subscription = manager.onStateChange((state) => {
      if (state === 'PoweredOn') finish();
      else if (state in STATE_ERRORS) finish(new Error(STATE_ERRORS[state]));
    }, true);
    if (done) subscription.remove(); // finished while subscribing
  });
  return { ready, cancel: () => finish(new Error('Connection cancelled')) };
}

/**
 * Scan for nearby BLE devices. `onDevice` is called for each report (a device can be reported
 * again, e.g. once its name is known). `onStarted` is called when scanning really starts, which
 * can be much later on first use: iOS first asks the user for Bluetooth permission. Returns a
 * function that stops the scan; it is safe to call at any time, also before scanning started.
 */
export function startBleScan(
  onDevice: (device: ScannedDevice) => void,
  onError: (message: string) => void,
  onStarted?: () => void,
): () => void {
  const manager = getBleManager();
  let stopped = false;
  const bluetooth = waitForBluetooth(manager);

  bluetooth.ready
    .then(async () => {
      if (stopped) return;
      await manager.startDeviceScan(null, { allowDuplicates: false }, (error, device) => {
        if (stopped) return;
        if (error) {
          onError(describeBleError(error));
        } else if (device) {
          onDevice({ id: device.id, name: device.name ?? device.localName, rssi: device.rssi });
        }
      });
      if (!stopped) onStarted?.();
    })
    .catch((error: unknown) => {
      if (!stopped) onError(toError(error).message);
    });

  return () => {
    if (stopped) return;
    stopped = true;
    bluetooth.cancel();
    manager.stopDeviceScan().catch(() => {
      // Bluetooth was off or the scan never started; nothing to stop.
    });
  };
}

function describeProperties(c: CharacteristicInfo): string {
  const props = [
    c.isNotifiable && 'notify',
    c.isIndicatable && 'indicate',
    c.isWritableWithoutResponse && 'write-no-resp',
    c.isWritableWithResponse && 'write',
  ].filter(Boolean);
  return props.length > 0 ? props.join('+') : 'read-only';
}

export interface BleTransportOptions {
  /** How long to try to reach the adapter. iOS itself would wait forever. */
  connectTimeoutMs?: number;
  /** Where discovery details go (shown in the Debug panel). */
  log?: (text: string) => void;
}

/**
 * Transport over Bluetooth LE. The adapter exposes a GATT service with one characteristic we
 * write commands to and one that notifies us of answers (sometimes the same one). Values travel
 * as base64; notifications arrive in arbitrary chunks, which the driver reassembles on `>`.
 */
export class BleTransport implements Transport {
  private state: 'idle' | 'connecting' | 'open' = 'idle';
  private cancelled = false; // disconnect() called while connecting
  private cancelWait: (() => void) | null = null; // stops waiting for Bluetooth
  private connectStarted = false; // this instance called connectToDevice
  private connecting: Promise<void> | null = null; // settles once connect() has fully unwound
  private closing = false; // disconnect() called while open: the coming disconnect is expected
  private closeError: Error | undefined;
  private notifyError: Error | undefined; // turning notifications on failed while connecting
  private choice: CharacteristicChoice | null = null;
  private subscriptions: Subscription[] = [];
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly connectTimeoutMs: number;
  private readonly log: ((text: string) => void) | undefined;

  constructor(
    private readonly deviceId: string,
    options: BleTransportOptions = {},
  ) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.log = options.log;
  }

  get isConnected(): boolean {
    return this.state === 'open';
  }

  connect(): Promise<void> {
    if (this.state !== 'idle') return Promise.reject(new Error('Already connected or connecting'));
    const attempt = this.runConnect();
    this.connecting = attempt.then(
      () => undefined,
      () => undefined,
    );
    return attempt;
  }

  private async runConnect(): Promise<void> {
    this.state = 'connecting';
    this.cancelled = false;
    this.connectStarted = false;
    this.closeError = undefined;
    this.notifyError = undefined;
    const manager = getBleManager();
    const id = this.deviceId;

    try {
      const bluetooth = waitForBluetooth(manager);
      this.cancelWait = bluetooth.cancel;
      await bluetooth.ready;
      this.cancelWait = null;
      this.throwIfCancelled();

      this.connectStarted = true;
      await withTimeout(
        manager.connectToDevice(id),
        this.connectTimeoutMs,
        () =>
          new Error(
            `The adapter did not answer within ${this.connectTimeoutMs / 1000} s. ` +
              'Is it plugged in, with the ignition on, and not connected to another app?',
          ),
      );
      this.throwIfCancelled();
      this.log?.('BLE: connected, discovering services');

      await manager.discoverAllServicesAndCharacteristicsForDevice(id);
      const characteristics = await this.listCharacteristics(manager);
      const choice = selectCharacteristics(characteristics);
      if (!choice) {
        throw new Error(
          'This device has no characteristic to write to and listen on. Is it an OBD adapter?',
        );
      }
      this.log?.(
        `BLE: using notify ${shortUuid(choice.notify.uuid)}, write ${shortUuid(choice.write.uuid)} ` +
          `(${choice.withResponse ? 'with' : 'without'} response)`,
      );
      this.choice = choice;

      this.subscriptions.push(
        manager.onDeviceDisconnected(id, (error) => this.handleDisconnected(error)),
        manager.monitorCharacteristicForDevice(
          id,
          choice.notify.serviceUUID,
          choice.notify.uuid,
          (error, characteristic) => this.handleNotification(error, characteristic?.value ?? null),
        ),
      );
      await this.waitForNotifications(manager, choice.notify);
      this.throwIfCancelled();

      this.state = 'open';
    } catch (error) {
      this.cancelWait = null;
      this.cleanup();
      this.state = 'idle';
      // Only if we got that far (before connectToDevice the device may belong to another
      // attempt), and not when disconnect() cancelled us: it already did this.
      if (this.connectStarted && !this.cancelled) {
        manager.cancelDeviceConnection(id).catch(() => {
          // Not connected (yet); nothing to cancel.
        });
      }
      throw toError(error);
    }
  }

  async disconnect(): Promise<void> {
    if (this.state === 'idle') return;
    const manager = getBleManager();
    if (this.state === 'connecting') {
      // connect() notices and cleans up. Cancelling also aborts a pending connectToDevice.
      this.cancelled = true;
      this.cancelWait?.();
      if (this.connectStarted) {
        await manager.cancelDeviceConnection(this.deviceId).catch(() => {});
      }
      // Resolve only once connect() has unwound: the next attempt (maybe to the same adapter)
      // starts when this resolves, and nothing of this attempt may touch it.
      await this.connecting;
      return;
    }
    this.closing = true;
    try {
      await manager.cancelDeviceConnection(this.deviceId);
    } catch {
      // Already gone.
    }
    // Usually handleDisconnected has run by now; if the event never comes, finish here.
    this.finishClose(undefined);
    this.closing = false;
  }

  async write(text: string): Promise<void> {
    const choice = this.choice;
    if (this.state !== 'open' || !choice) throw new Error('Not connected');
    const manager = getBleManager();
    const { serviceUUID, uuid } = choice.write;
    try {
      for (const part of splitForBle(text)) {
        const value = textToBase64(part);
        if (choice.withResponse) {
          await manager.writeCharacteristicWithResponseForDevice(
            this.deviceId,
            serviceUUID,
            uuid,
            value,
          );
        } else {
          await manager.writeCharacteristicWithoutResponseForDevice(
            this.deviceId,
            serviceUUID,
            uuid,
            value,
          );
        }
      }
    } catch (error) {
      throw toError(error);
    }
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private throwIfCancelled(): void {
    if (this.cancelled) throw new Error('Connection cancelled');
  }

  /** Read every service and characteristic, logging them all (useful for unknown adapters). */
  private async listCharacteristics(manager: BleManager): Promise<CharacteristicInfo[]> {
    const result: CharacteristicInfo[] = [];
    for (const service of await manager.servicesForDevice(this.deviceId)) {
      const characteristics = await manager.characteristicsForDevice(this.deviceId, service.uuid);
      const infos = characteristics.map((c): CharacteristicInfo => ({
        serviceUUID: service.uuid,
        uuid: c.uuid,
        isNotifiable: c.isNotifiable,
        isIndicatable: c.isIndicatable,
        isWritableWithResponse: c.isWritableWithResponse,
        isWritableWithoutResponse: c.isWritableWithoutResponse,
      }));
      const described = infos.map((c) => `${shortUuid(c.uuid)} [${describeProperties(c)}]`);
      this.log?.(`BLE: service ${shortUuid(service.uuid)}: ${described.join(', ') || 'none'}`);
      result.push(...infos);
    }
    return result;
  }

  /**
   * The library turns notifications on in the background and gives no signal when it is done.
   * Anything the adapter sends before that is lost, including the answer to ATZ, so wait until
   * the characteristic reports it is notifying.
   */
  private async waitForNotifications(manager: BleManager, notify: CharacteristicRef) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      this.throwIfCancelled();
      if (this.notifyError) throw this.notifyError;
      const characteristics = await manager.characteristicsForDevice(
        this.deviceId,
        notify.serviceUUID,
      );
      if (characteristics.find((c) => c.uuid === notify.uuid)?.isNotifying) return;
      await sleep(50);
    }
    if (this.notifyError) throw this.notifyError;
    this.log?.('BLE: notifications not confirmed after 2 s, continuing anyway');
  }

  private handleNotification(error: BleError | null, value: string | null): void {
    if (error) {
      if (this.state === 'connecting') {
        // Turning notifications on failed, e.g. the adapter wants pairing or encryption. Fail
        // the connect with this reason instead of a misleading "ATZ: no answer" later.
        if (!this.notifyError) {
          const uuid = this.choice ? shortUuid(this.choice.notify.uuid) : '?';
          this.notifyError = new Error(
            `Could not enable notifications on ${uuid}: ${describeBleError(error)}`,
          );
          this.log?.(`BLE: ${this.notifyError.message}`);
        }
        return;
      }
      // Also fires when we disconnect on purpose; only an unexpected error ends the connection.
      // Keep the first error: iOS follows it with a less useful "Operation was cancelled".
      if (this.state === 'open' && !this.closing && !this.closeError) {
        this.closeError = new Error(`Notifications stopped: ${describeBleError(error)}`);
        getBleManager()
          .cancelDeviceConnection(this.deviceId)
          .catch(() => this.finishClose(this.closeError));
      }
      return;
    }
    if (value === null || this.state === 'idle') return;
    const chunk = base64ToText(value);
    for (const listener of [...this.dataListeners]) listener(chunk);
  }

  private handleDisconnected(error: BleError | null): void {
    if (this.closing) {
      this.finishClose(undefined);
    } else {
      this.finishClose(
        this.closeError ??
          new Error(
            error ? `Adapter disconnected: ${describeBleError(error)}` : 'Adapter disconnected',
          ),
      );
    }
  }

  /** Runs once per connection: back to idle, then tell the listeners. */
  private finishClose(error: Error | undefined): void {
    if (this.state !== 'open') return;
    this.cleanup();
    this.state = 'idle';
    for (const listener of [...this.closeListeners]) listener(error);
  }

  private cleanup(): void {
    for (const subscription of this.subscriptions) subscription.remove();
    this.subscriptions = [];
    this.choice = null;
  }
}
