import { DebugLog } from './debugLog';
import { Elm327, type Elm327Options } from './elm327';
import { type PollerStats, RpmPoller, type RpmPollerOptions, type RpmSample } from './rpmPoller';
import { ShiftLight, type ShiftLightConfig } from './shiftLight';
import type { Transport } from './transport';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'lost' | 'failed';

/** What the screen shows. A new object only when something visible changed. */
export interface ShiftLightView {
  /** Rounded to 10 RPM so the digits don't flicker; null = NO DATA. */
  rpm: number | null;
  active: boolean;
  stale: boolean;
}

export const NO_DATA_VIEW: ShiftLightView = Object.freeze({
  rpm: null,
  active: false,
  stale: true,
});

export interface SessionStatus {
  connection: ConnectionState;
  /** Why connecting failed or the connection was lost. */
  error: string | null;
  stats: PollerStats | null;
  /** While connected: why the car is not answering right now, e.g. "010C1: NO DATA". */
  carError: string | null;
}

export interface ConnectOptions {
  /** For the debug log, e.g. "the simulated car" or "192.168.1.20:35000". */
  label: string;
  /** Added under the error when connecting fails: the usual causes for this connection kind. */
  hint?: string;
}

export interface SessionOptions {
  /**
   * Clock in ms for samples and staleness. Must be monotonic (performance.now): with the wall
   * clock, a backward step of the phone's time would freeze the RPM and keep the light on.
   */
  now?: () => number;
  elm?: Elm327Options;
  poller?: RpmPollerOptions;
}

export type ShiftLightSettings = Pick<
  ShiftLightConfig,
  'thresholdRpm' | 'leadMs' | 'hysteresisRpm'
>;

/** Show "car not answering" only once the failures are not just a single hiccup. */
const CAR_SILENT_AFTER_ERRORS = 3;
/** Never wait longer than this for the previous transport to close. */
const CLOSE_WAIT_MS = 3000;

interface Attempt {
  transport: Transport;
  elm: Elm327;
}

interface Pipeline extends Attempt {
  poller: RpmPoller;
  unsubscribers: (() => void)[];
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One connection to a car, end to end: transport → Elm327 → RpmPoller → ShiftLight. Pure: the
 * transport comes from a factory, so this runs in Node tests and in the app alike.
 *
 * - connect() / disconnect(). Disconnecting while connecting cancels the attempt at once
 *   (driver and transport), and the next connect waits until that transport has closed, so two
 *   connections never share an adapter.
 * - tick() feeds new samples to the ShiftLight and returns what the screen shows. Call it every
 *   frame while connecting or connected.
 * - subscribe() reports status changes: connection state, errors, stats.
 *
 * Fail safe: without a connection or without fresh samples, tick() returns NO DATA, light off.
 * The session ends by itself only when the link is lost. If the car stops answering (ignition
 * off, bus errors), it stays connected, shows NO DATA and keeps asking.
 */
export class ShiftLightSession {
  readonly debugLog = new DebugLog();
  private readonly light: ShiftLight;
  private readonly now: () => number;
  private readonly options: SessionOptions;
  private readonly listeners = new Set<(status: SessionStatus) => void>();

  private current: SessionStatus = {
    connection: 'disconnected',
    error: null,
    stats: null,
    carError: null,
  };
  private attempt: Attempt | null = null;
  private pipeline: Pipeline | null = null;
  /** Resolves when the last transport we closed has finished closing. */
  private closing: Promise<void> = Promise.resolve();
  private samples: RpmSample[] = [];
  private view: ShiftLightView = NO_DATA_VIEW;

  constructor(settings: ShiftLightSettings, options: SessionOptions = {}) {
    this.light = new ShiftLight({ ...settings });
    this.now = options.now ?? (() => performance.now());
    this.options = options;
  }

  get status(): SessionStatus {
    return this.current;
  }

  /** Called on every status change. Returns an unsubscribe function. (Bound: pass it around.) */
  subscribe = (listener: (status: SessionStatus) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Threshold, lead time and hysteresis apply at once, also while connected. */
  setConfig(settings: Partial<ShiftLightSettings>): void {
    this.light.setConfig(settings);
  }

  /** Report a problem found before connecting, e.g. no IP address entered. */
  fail(message: string): void {
    this.setStatus({ connection: 'failed', error: message, stats: null, carError: null });
  }

  async connect(createTransport: () => Transport, options: ConnectOptions): Promise<void> {
    if (this.attempt || this.pipeline) return;
    let transport: Transport;
    try {
      transport = createTransport();
    } catch (error) {
      this.fail(describe(error));
      return;
    }
    const elm = new Elm327(transport, this.debugLog, this.options.elm);
    const attempt: Attempt = { transport, elm };
    this.attempt = attempt;
    this.setStatus({ connection: 'connecting', error: null, stats: null, carError: null });
    this.debugLog.add('info', `Connecting to ${options.label}`);

    try {
      // A cancelled attempt may still be closing (a BLE link takes a moment): never overlap.
      await Promise.race([this.closing, delay(CLOSE_WAIT_MS)]);
      if (this.attempt !== attempt) return;
      await transport.connect();
      await elm.init();
      await elm.detectFastRpm();
    } catch (error) {
      if (this.attempt !== attempt) return; // cancelled: disconnect() already cleaned up
      this.attempt = null;
      this.close(attempt);
      const text = describe(error);
      this.debugLog.add('error', `Connect failed: ${text}`);
      const shown = options.hint ? `${text}\n${options.hint}` : text;
      this.setStatus({ connection: 'failed', error: shown, stats: null, carError: null });
      return;
    }

    if (this.attempt !== attempt) return;
    this.attempt = null;
    this.startPolling(attempt);
  }

  /** Stop everything: also cancels a connect in progress. */
  disconnect(): void {
    const attempt = this.attempt;
    this.attempt = null;
    if (attempt) this.close(attempt);
    this.teardown();
    this.setStatus({ connection: 'disconnected', error: null, stats: null, carError: null });
    this.debugLog.add('info', 'Disconnected');
  }

  /** Feed new samples to the shift light and return what to show now. */
  tick(now: number = this.now()): ShiftLightView {
    const samples = this.samples;
    this.samples = [];
    // Usually 0 or 1 new sample per frame; feed every one so none is lost.
    let state = this.light.update(samples[0] ?? null, now);
    for (let i = 1; i < samples.length; i++) state = this.light.update(samples[i], now);

    const rpm = state.rpm === null ? null : Math.round(state.rpm / 10) * 10;
    const shown = this.view;
    if (rpm !== shown.rpm || state.active !== shown.active || state.stale !== shown.stale) {
      this.view = { rpm, active: state.active, stale: state.stale };
    }
    return this.view;
  }

  private startPolling({ transport, elm }: Attempt): void {
    const poller = new RpmPoller(elm, { now: this.now, ...this.options.poller });
    let errorsInRow = 0;
    let lastError = 'connection closed';
    const pipeline: Pipeline = { transport, elm, poller, unsubscribers: [] };
    pipeline.unsubscribers.push(
      poller.on('sample', (sample) => {
        this.samples.push(sample);
        errorsInRow = 0;
        if (this.current.carError !== null) this.patchStatus({ carError: null });
      }),
      poller.on('error', (error) => {
        lastError = error.message;
        errorsInRow++;
        if (errorsInRow >= CAR_SILENT_AFTER_ERRORS && this.current.carError !== error.message) {
          this.patchStatus({ carError: error.message });
        }
      }),
      poller.on('stats', (stats) => this.patchStatus({ stats })),
      poller.on('state', (state) => {
        if (state === 'disconnected') this.lose(pipeline, lastError);
      }),
      transport.onClose((error) => {
        this.lose(pipeline, error ? describe(error) : 'connection closed');
      }),
    );
    this.pipeline = pipeline;
    this.samples = [];
    this.light.reset();
    poller.start();
    this.setStatus({ connection: 'connected', error: null, stats: null, carError: null });
  }

  /** The link is gone: tear down and show why. */
  private lose(pipeline: Pipeline, reason: string): void {
    if (this.pipeline !== pipeline) return;
    this.teardown();
    const error = `Connection lost: ${reason}`;
    this.debugLog.add('error', error);
    this.setStatus({ connection: 'lost', error, stats: null, carError: null });
  }

  private teardown(): void {
    const pipeline = this.pipeline;
    if (!pipeline) return;
    this.pipeline = null;
    for (const unsubscribe of pipeline.unsubscribers) unsubscribe();
    pipeline.poller.stop();
    this.close(pipeline);
    this.samples = [];
    this.light.reset();
  }

  /** Stop the driver (fails its pending commands) and close the transport. */
  private close({ transport, elm }: Attempt): void {
    elm.dispose();
    const closed = transport.disconnect().catch(() => {
      // Already closed or never connected.
    });
    this.closing = Promise.all([this.closing, closed]).then(() => undefined);
  }

  private patchStatus(changes: Partial<SessionStatus>): void {
    this.setStatus({ ...this.current, ...changes });
  }

  private setStatus(status: SessionStatus): void {
    this.current = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}
