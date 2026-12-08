import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockTransport } from '../transports/mock';
import { mulberry32 } from './random';
import { NO_DATA_VIEW, type SessionStatus, ShiftLightSession } from './session';
import type { Transport } from './transport';

// Note: src/core may not import transports in app code (ESLint enforces it); tests may, to run
// the session against the realistic mock adapter.

/** A car whose RPM the test sets. */
function stubCar(rpm = 3000) {
  return {
    value: rpm,
    rpm() {
      return this.value;
    },
  };
}

function setup(threshold = 5500) {
  const car = stubCar();
  const transports: MockTransport[] = [];
  const create = () => {
    const mock = new MockTransport({
      car,
      random: mulberry32(transports.length + 1),
      latencyMs: 20,
      jitterMs: 0,
      timeoutRate: 0,
      connectDelayMs: 10,
    });
    transports.push(mock);
    return mock;
  };
  const session = new ShiftLightSession(
    { thresholdRpm: threshold, leadMs: 150, hysteresisRpm: 200 },
    { now: () => Date.now() },
  );
  const statuses: SessionStatus[] = [];
  session.subscribe((status) => statuses.push(status));
  return { car, create, transports, session, statuses };
}

/** The connection states in order, without repeats (stats updates also notify). */
function connections(statuses: readonly SessionStatus[]): string[] {
  return statuses.map((s) => s.connection).filter((c, i, all) => i === 0 || c !== all[i - 1]);
}

async function connected(threshold?: number) {
  const s = setup(threshold);
  const connecting = s.session.connect(s.create, { label: 'the mock', hint: 'Check the mock.' });
  await vi.advanceTimersByTimeAsync(2000); // init (incl. the protocol search) + fast RPM probe
  await connecting;
  expect(s.session.status.connection).toBe('connected');
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ShiftLightSession', () => {
  it('connects, polls and shows the RPM', async () => {
    const { session, statuses } = await connected();
    await vi.advanceTimersByTimeAsync(300);
    expect(session.tick()).toEqual({ rpm: 3000, active: false, stale: false });
    expect(connections(statuses)).toEqual(['connecting', 'connected']);

    await vi.advanceTimersByTimeAsync(1000);
    expect(session.status.stats?.samplesPerSec).toBeGreaterThan(5);
    session.disconnect();
  });

  it('returns the same view object until something visible changes', async () => {
    const { session } = await connected();
    await vi.advanceTimersByTimeAsync(300);
    const first = session.tick();
    expect(session.tick()).toBe(first);
    session.disconnect();
  });

  it('turns the light on above the threshold and applies settings while connected', async () => {
    const { session, car } = await connected(5500);
    car.value = 6000;
    await vi.advanceTimersByTimeAsync(300);
    expect(session.tick().active).toBe(true);

    session.setConfig({ thresholdRpm: 7000 });
    await vi.advanceTimersByTimeAsync(400); // past minOnMs
    expect(session.tick()).toMatchObject({ rpm: 6000, active: false });
    session.disconnect();
  });

  it('cancels a connect during init: driver stops, transport closes, next connect works', async () => {
    const { session, create, transports } = setup();
    const connecting = session.connect(create, { label: 'the mock' });
    await vi.advanceTimersByTimeAsync(30); // connected, init running
    const mock = transports[0];
    const write = vi.spyOn(mock, 'write');
    expect(mock.isConnected).toBe(true);

    session.disconnect();
    await connecting;
    expect(session.status.connection).toBe('disconnected');
    expect(mock.isConnected).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(write).not.toHaveBeenCalled(); // nothing written after the cancel

    const again = session.connect(create, { label: 'the mock' });
    await vi.advanceTimersByTimeAsync(2000);
    await again;
    expect(session.status.connection).toBe('connected');
    expect(transports).toHaveLength(2);
    session.disconnect();
  });

  it('cancels a connect before the transport is even connected', async () => {
    const { session, create, transports, statuses } = setup();
    const connecting = session.connect(create, { label: 'the mock' });
    await vi.advanceTimersByTimeAsync(5);
    session.disconnect();
    await connecting;
    await vi.advanceTimersByTimeAsync(1000);
    expect(transports[0].isConnected).toBe(false);
    expect(connections(statuses)).toEqual(['connecting', 'disconnected']);
  });

  it('waits for the previous transport to close before connecting again', async () => {
    const { session, create } = setup();
    let closeDone: () => void = () => {};
    const slowClose = (): Transport => {
      const mock = create();
      const disconnect = mock.disconnect.bind(mock);
      mock.disconnect = async () => {
        await new Promise<void>((resolve) => {
          closeDone = resolve;
        });
        await disconnect();
      };
      return mock;
    };

    const first = session.connect(slowClose, { label: 'first' });
    await vi.advanceTimersByTimeAsync(30);
    session.disconnect(); // its transport is still closing
    await first;

    let secondConnectCalled = false;
    const second = session.connect(
      () => {
        const mock = create();
        const connect = mock.connect.bind(mock);
        mock.connect = () => {
          secondConnectCalled = true;
          return connect();
        };
        return mock;
      },
      { label: 'second' },
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(secondConnectCalled).toBe(false);

    closeDone();
    await vi.advanceTimersByTimeAsync(2000);
    await second;
    expect(secondConnectCalled).toBe(true);
    expect(session.status.connection).toBe('connected');
    session.disconnect();
  });

  it('reports a lost link with its cause and shows NO DATA', async () => {
    const { session, transports } = await connected();
    await vi.advanceTimersByTimeAsync(300);
    expect(session.tick().stale).toBe(false);

    await transports[0].disconnect(); // the link drops
    await vi.advanceTimersByTimeAsync(10);
    expect(session.status.connection).toBe('lost');
    expect(session.status.error).toMatch(/^Connection lost: /);
    expect(session.tick()).toEqual(NO_DATA_VIEW);
  });

  it('stays connected while the car is silent, shows NO DATA, and recovers by itself', async () => {
    const { session, transports, car } = await connected(5500);
    car.value = 6000;
    await vi.advanceTimersByTimeAsync(300);
    expect(session.tick()).toMatchObject({ rpm: 6000, active: true });

    transports[0].ignitionOn = false; // the car stops answering
    await vi.advanceTimersByTimeAsync(3000);
    expect(session.status.connection).toBe('connected');
    expect(session.status.carError).toBe('010C1: NO DATA');
    expect(session.tick()).toEqual(NO_DATA_VIEW); // fail safe: light off

    transports[0].ignitionOn = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.status.carError).toBeNull();
    expect(session.tick()).toMatchObject({ rpm: 6000, stale: false });
    session.disconnect();
  });

  it('fails with the hint when the car does not answer at connect time', async () => {
    const { session, create } = setup();
    const connecting = session.connect(
      () => {
        const mock = create() as MockTransport;
        mock.ignitionOn = false;
        return mock;
      },
      { label: 'the mock', hint: 'Is the ignition on?' },
    );
    await vi.advanceTimersByTimeAsync(3000);
    await connecting;
    expect(session.status.connection).toBe('failed');
    expect(session.status.error).toBe('NoDataError: 0100: NO DATA\nIs the ignition on?');
  });

  it('reports problems found before connecting', () => {
    const { session } = setup();
    session.fail("Enter the emulator's IP address");
    expect(session.status).toMatchObject({
      connection: 'failed',
      error: "Enter the emulator's IP address",
    });
  });

  it('shows NO DATA when not connected', () => {
    const { session } = setup();
    expect(session.tick()).toEqual(NO_DATA_VIEW);
  });
});
