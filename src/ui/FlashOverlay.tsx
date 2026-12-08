import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet } from 'react-native';

import { FLASH_PERIOD_MS, nextOnsetDelayMs } from '../core/flash';
import { colors } from './theme';

/** A phase value inside the dark half: the overlay is invisible there. */
const DARK = 0.75;

/**
 * Full-screen flashing layer. Rendered behind the content, so the white RPM digits stay
 * readable on the red. Hard on/off steps (no fade) give the strongest signal.
 *
 * The pulse is a native-driver loop (it runs on the UI thread, so the rhythm stays even when
 * JavaScript is busy): a phase goes 0 → 1 once per period, bright for the first half and dark
 * for the second. The 3 Hz rule (src/core/flash.ts) also holds when the light goes off and on
 * again quickly: the next pulse then waits until a full period after the previous flash ended.
 * Turning off is always immediate.
 */
export function FlashOverlay({ active }: { active: boolean }) {
  const [phase] = useState(() => new Animated.Value(DARK));
  const opacity = useMemo(
    () => phase.interpolate({ inputRange: [0, 0.499, 0.5, 1], outputRange: [1, 1, 0, 0] }),
    [phase],
  );
  /** When the last flash that showed a pulse ended. */
  const lastFlashEnded = useRef<number | null>(null);

  useEffect(() => {
    if (!active) return;
    let started = false;
    const loop = Animated.loop(
      Animated.timing(phase, {
        toValue: 1,
        duration: FLASH_PERIOD_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const start = () => {
      started = true;
      phase.setValue(0);
      loop.start();
    };
    const delayMs = nextOnsetDelayMs(lastFlashEnded.current, performance.now());
    const timer = delayMs > 0 ? setTimeout(start, delayMs) : null;
    if (timer === null) start();

    return () => {
      if (timer !== null) clearTimeout(timer);
      loop.stop();
      phase.setValue(DARK);
      if (started) lastFlashEnded.current = performance.now();
    };
  }, [active, phase]);

  return <Animated.View style={[styles.flash, { opacity }]} />;
}

const styles = StyleSheet.create({
  flash: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.flash,
    pointerEvents: 'none',
  },
});
