import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { Settings } from '../core/settings';
import { startBleScan } from '../transports/ble';
import { isLikelyAdapter, type ScannedDevice, sortDevices } from '../transports/bleHelpers';
import { colors, spacing } from './theme';

const SCAN_MS = 10_000;
const MAX_ROWS = 8;

interface Props {
  deviceId: string;
  deviceName: string;
  onChange: (changes: Partial<Settings>) => void;
  disabled?: boolean;
}

/**
 * Choose the OBD adapter: scan, tap a device, and it is remembered. Connect then goes straight
 * to the saved device without scanning again.
 */
export const BleSettings = memo(function BleSettings({
  deviceId,
  deviceName,
  onChange,
  disabled,
}: Props) {
  const [scanning, setScanning] = useState(false);
  const [found, setFound] = useState<ScannedDevice[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);

  const stopScan = useCallback(() => {
    stopRef.current?.();
    stopRef.current = null;
    setScanning(false);
  }, []);

  const startScan = useCallback(() => {
    stopRef.current?.();
    setFound([]);
    setScanError(null);
    setScanning(true);
    stopRef.current = startBleScan(
      (device) =>
        setFound((list) => (list.some((d) => d.id === device.id) ? list : [...list, device])),
      (error) => {
        stopRef.current?.();
        stopRef.current = null;
        setScanning(false);
        setScanError(error);
      },
    );
  }, []);

  // Scanning costs battery and slows down connecting: stop after a while, and when connecting.
  useEffect(() => {
    if (!scanning) return;
    const timer = setTimeout(stopScan, SCAN_MS);
    return () => clearTimeout(timer);
  }, [scanning, stopScan]);

  useEffect(() => {
    if (disabled && stopRef.current) stopScan();
  }, [disabled, stopScan]);

  useEffect(() => () => stopRef.current?.(), []);

  const choose = (device: ScannedDevice) => {
    stopScan();
    setFound([]);
    onChange({ bleDeviceId: device.id, bleDeviceName: device.name ?? '' });
  };

  // Phones see lots of anonymous BLE devices (headphones, trackers, TVs); adapters have a name.
  const named = sortDevices(found.filter((d) => d.name)).slice(0, MAX_ROWS);
  const unnamed = found.filter((d) => !d.name).length;
  const showList = scanning || found.length > 0;

  return (
    <View style={styles.container}>
      <View style={styles.row}>
        <View style={styles.current}>
          <Text style={styles.label}>Adapter</Text>
          <Text style={[styles.value, !deviceId && styles.muted]} numberOfLines={1}>
            {deviceId ? deviceName || deviceId : 'None chosen. Tap Scan.'}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          onPress={scanning ? stopScan : startScan}
          style={({ pressed }) => [
            styles.scan,
            disabled && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.scanText}>{scanning ? 'Stop' : 'Scan'}</Text>
        </Pressable>
      </View>

      {scanError && <Text style={styles.error}>{scanError}</Text>}

      {showList && (
        <View style={styles.list}>
          {named.map((device) => {
            const selected = device.id === deviceId;
            return (
              <Pressable
                key={device.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => choose(device)}
                style={({ pressed }) => [
                  styles.device,
                  selected && styles.selected,
                  pressed && styles.pressed,
                ]}
              >
                <Text
                  style={[styles.deviceName, isLikelyAdapter(device.name) && styles.likely]}
                  numberOfLines={1}
                >
                  {device.name}
                </Text>
                <Text style={styles.rssi}>{device.rssi === null ? '' : `${device.rssi} dBm`}</Text>
              </Pressable>
            );
          })}
          <Text style={styles.muted}>
            {scanning ? 'Scanning…' : named.length === 0 ? 'No named devices found.' : ''}
            {unnamed > 0 ? ` ${unnamed} unnamed hidden.` : ''}
          </Text>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    gap: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  current: {
    flex: 1,
  },
  label: {
    color: colors.muted,
    fontSize: 12,
    marginBottom: spacing.xs,
  },
  value: {
    color: colors.text,
    fontSize: 16,
  },
  muted: {
    color: colors.muted,
    fontSize: 13,
  },
  scan: {
    minHeight: 44,
    minWidth: 80,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  scanText: {
    color: colors.accent,
    fontSize: 16,
    fontWeight: '600',
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
  error: {
    color: colors.error,
    fontSize: 13,
  },
  list: {
    gap: spacing.xs,
  },
  device: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    paddingHorizontal: spacing.md,
  },
  selected: {
    borderColor: colors.accent,
  },
  deviceName: {
    flex: 1,
    color: colors.text,
    fontSize: 16,
  },
  likely: {
    color: colors.accent,
    fontWeight: '600',
  },
  rssi: {
    color: colors.muted,
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
});
