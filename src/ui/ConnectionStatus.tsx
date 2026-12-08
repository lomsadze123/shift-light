import { memo } from 'react';
import { StyleSheet, Text } from 'react-native';

import type { PollerStats } from '../core/rpmPoller';
import { colors } from './theme';
import type { ConnectionState } from './useShiftLight';

interface Props {
  connection: ConnectionState;
  stats: PollerStats | null;
  error: string | null;
  /** While connected: why the car is not answering right now. */
  carError: string | null;
}

const LABELS: Record<ConnectionState, string> = {
  disconnected: 'Not connected',
  connecting: 'Connecting…',
  connected: 'Connected',
  lost: 'Connection lost',
  failed: 'Connection failed',
};

/** State, sample rate, round-trip time, errors; plus why the car is silent, if it is. */
export const ConnectionStatus = memo(function ConnectionStatus({
  connection,
  stats,
  error,
  carError,
}: Props) {
  const bad = connection === 'lost' || connection === 'failed';
  const parts = [LABELS[connection]];
  if (connection === 'connected' && stats) {
    parts.push(
      `${stats.samplesPerSec.toFixed(1)} Hz`,
      `${stats.avgRttMs.toFixed(0)} ms (p95 ${stats.p95RttMs.toFixed(0)})`,
      `${stats.errors} err`,
    );
  }

  const silent = connection === 'connected' && carError !== null;

  return (
    <Text style={[styles.text, bad && styles.bad]} numberOfLines={bad ? 6 : 3}>
      {parts.join(' · ')}
      {bad && error ? `\n${error}` : ''}
      {silent && <Text style={styles.bad}>{`\nCar not answering: ${carError}`}</Text>}
    </Text>
  );
});

const styles = StyleSheet.create({
  text: {
    color: colors.muted,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
  },
  bad: {
    color: colors.error,
  },
});
