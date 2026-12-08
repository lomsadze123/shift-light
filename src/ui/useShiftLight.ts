import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { DebugLog } from '../core/debugLog';
import { NO_DATA_VIEW, ShiftLightSession, type ShiftLightView } from '../core/session';
import type { Settings } from '../core/settings';
import type { Transport } from '../core/transport';
import { BleTransport } from '../transports/ble';
import { MockTransport } from '../transports/mock';
import { mockCarOptions, SimulatedCar } from '../transports/simulatedCar';
import { TcpTransport } from '../transports/tcp';
import { createNativeSocket } from '../transports/tcpNative';

export type { ConnectionState, ShiftLightView } from '../core/session';
export type ConnectionKind = 'mock' | 'tcp' | 'ble';

/** Screen refresh while connecting or connected. */
const FRAME_MS = 16;

/** Shown under a failed connection: the usual causes per connection kind. */
const HINTS: Partial<Record<ConnectionKind, string>> = {
  tcp:
    'Is the emulator running with "elm -n 35000 -i 0.0.0.0", on the same Wi-Fi, ' +
    'and is Local Network access allowed for this app (Settings → Privacy)?',
  ble:
    'Is the adapter plugged in with the ignition on, not connected to another app, ' +
    'and is Bluetooth allowed for this app?',
};

/** How to build the transport for a connection kind, or why it can't be built. */
function transportFor(
  kind: ConnectionKind,
  settings: Settings,
  debugLog: DebugLog,
): { create: () => Transport; label: string } | { error: string } {
  switch (kind) {
    case 'mock':
      return {
        create: () =>
          new MockTransport({
            car: new SimulatedCar({ scenario: 'pull', ...mockCarOptions(settings.thresholdRpm) }),
          }),
        label: 'the simulated car',
      };
    case 'tcp':
      if (settings.tcpHost === '') return { error: "Enter the emulator's IP address" };
      return {
        create: () => new TcpTransport(settings.tcpHost, settings.tcpPort, createNativeSocket),
        label: `${settings.tcpHost}:${settings.tcpPort}`,
      };
    case 'ble':
      if (settings.bleDeviceId === '') return { error: 'Scan and choose your adapter first' };
      return {
        create: () =>
          new BleTransport(settings.bleDeviceId, { log: (text) => debugLog.add('info', text) }),
        label: settings.bleDeviceName || settings.bleDeviceId,
      };
  }
}

/**
 * React wrapper around ShiftLightSession (src/core/session.ts), which owns the whole pipeline
 * and is tested in Node. This hook only builds the transports, forwards settings, and refreshes
 * the view every frame while connecting or connected.
 */
export function useShiftLight(settings: Settings) {
  const [session] = useState(
    () =>
      new ShiftLightSession({
        thresholdRpm: settings.thresholdRpm,
        leadMs: settings.leadMs,
        hysteresisRpm: settings.hysteresisRpm,
      }),
  );
  const status = useSyncExternalStore(session.subscribe, () => session.status);
  const [view, setView] = useState<ShiftLightView>(NO_DATA_VIEW);
  const settingsRef = useRef(settings);

  // Settings can change at any time (threshold buttons, advanced section).
  useEffect(() => {
    settingsRef.current = settings;
    session.setConfig({
      thresholdRpm: settings.thresholdRpm,
      leadMs: settings.leadMs,
      hysteresisRpm: settings.hysteresisRpm,
    });
  }, [session, settings]);

  // Frame loop, only while it can show data. A plain timer, not requestAnimationFrame: when the
  // app is inactive (Control Center, a call, a permission alert) iOS keeps pacing timers, while
  // requestAnimationFrame turns into a busy loop. setView ignores an unchanged view object.
  const live = status.connection === 'connecting' || status.connection === 'connected';
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setView(session.tick()), FRAME_MS);
    return () => {
      clearInterval(timer);
      setView(NO_DATA_VIEW); // a later connection must not start with this one's last view
    };
  }, [live, session]);
  // Fail safe: without a connection there is never anything to show.
  const shown = live ? view : NO_DATA_VIEW;

  const connect = useCallback(
    (kind: ConnectionKind) => {
      const transport = transportFor(kind, settingsRef.current, session.debugLog);
      if ('error' in transport) {
        session.fail(transport.error);
        return;
      }
      void session.connect(transport.create, { label: transport.label, hint: HINTS[kind] });
    },
    [session],
  );

  const disconnect = useCallback(() => session.disconnect(), [session]);

  // Leaving the screen: stop everything.
  useEffect(() => () => session.disconnect(), [session]);

  return {
    ...shown,
    connection: status.connection,
    error: status.error,
    carError: status.carError,
    stats: status.stats,
    debugLog: session.debugLog,
    connect,
    disconnect,
  };
}
