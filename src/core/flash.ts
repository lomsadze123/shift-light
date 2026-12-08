/**
 * Timing of the full-screen flash. Pure, so the photosensitivity rule can be tested.
 *
 * Rule (PLAN.md, Section 7): the flash pulses at 3 Hz or slower. Every pulse starts with its
 * bright half, so two bright onsets must never be less than 1000 / 3 ms apart, also when the
 * light goes off and on again quickly.
 */
export const MAX_FLASH_HZ = 3;
export const FLASH_HZ = 2.5;
/** One full bright + dark cycle. */
export const FLASH_PERIOD_MS = 1000 / FLASH_HZ;

/**
 * How long to wait before the first bright pulse when the light turns on.
 *
 * `previousFlashEndedAt` is when the previous flash stopped (null if it never showed a pulse).
 * Its last pulse started at or before that moment, so waiting until one full period after it
 * keeps pulses at FLASH_HZ or slower, whatever the light did before. A fresh start (the light
 * was off for at least a period) flashes at once.
 */
export function nextOnsetDelayMs(previousFlashEndedAt: number | null, now: number): number {
  if (previousFlashEndedAt === null) return 0;
  return Math.max(0, previousFlashEndedAt + FLASH_PERIOD_MS - now);
}
