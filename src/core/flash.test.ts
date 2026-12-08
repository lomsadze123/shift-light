import { describe, expect, it } from 'vitest';

import { FLASH_HZ, FLASH_PERIOD_MS, MAX_FLASH_HZ, nextOnsetDelayMs } from './flash';
import { mulberry32 } from './random';

/**
 * Bright onsets of a flash driven like FlashOverlay does it, for a light that turns on at
 * toggles[0], off at toggles[1], on at toggles[2], … `driftMs` makes each loop iteration a bit
 * longer, like a native animation that restarts on the next screen frame.
 */
function onsets(toggles: readonly number[], driftMs = 0): number[] {
  const result: number[] = [];
  let ended: number | null = null;
  for (let i = 0; i < toggles.length; i += 2) {
    const on = toggles[i];
    const off = toggles[i + 1] ?? on + 5000;
    const start = on + nextOnsetDelayMs(ended, on);
    if (start >= off) continue; // turned off again before the first pulse: nothing shown
    for (let t = start; t < off; t += FLASH_PERIOD_MS + driftMs) result.push(t);
    ended = off;
  }
  return result;
}

describe('flash timing', () => {
  it('stays at or below the 3 Hz photosensitivity limit', () => {
    expect(MAX_FLASH_HZ).toBe(3);
    expect(FLASH_HZ).toBeLessThanOrEqual(MAX_FLASH_HZ);
    expect(FLASH_PERIOD_MS).toBeGreaterThanOrEqual(1000 / MAX_FLASH_HZ);
  });

  it('starts the first pulse at once', () => {
    expect(nextOnsetDelayMs(null, 12_345)).toBe(0);
    expect(nextOnsetDelayMs(0, 10_000)).toBe(0); // the last flash ended long ago
  });

  it('delays a quick re-activation until a full period after the last flash', () => {
    expect(nextOnsetDelayMs(1000, 1100)).toBe(FLASH_PERIOD_MS - 100);
  });

  it('never pulses faster than 3 Hz, however the light toggles', () => {
    const random = mulberry32(42);
    for (let run = 0; run < 2000; run++) {
      // Random on/off edges on 16 ms frames, from very quick flicker to long holds.
      const toggles: number[] = [];
      let t = 0;
      for (let i = 0; i < 20; i++) {
        t += 16 * (1 + Math.floor(random() * (random() < 0.7 ? 5 : 60)));
        toggles.push(t);
      }
      const times = onsets(toggles, random() * 17);
      for (let i = 1; i < times.length; i++) {
        expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(1000 / MAX_FLASH_HZ);
      }
    }
  });
});
