import { type AudioPlayer, createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

// 120 ms tone + 280 ms silence (scripts/make-beep.ts): looping it gives 2.5 beeps per second.
// Metro bundles assets through require(); it returns an asset id.
const BEEP = require('../../assets/beep.wav');

function apply(beep: AudioPlayer, active: boolean): void {
  if (active) {
    beep.play();
  } else {
    beep.pause();
    // Rewind now, so the next start begins with the tone without waiting for a seek.
    beep.seekTo(0).catch(() => {});
  }
}

/**
 * Beep repeatedly while `active` is true. Plays even with the iPhone's silent switch on.
 *
 * `active` is the only source of truth. After a phone call (or a return from the background)
 * expo-audio resumes the paused loop by itself, even if the light went off in the meantime. So
 * every status update and every return to the foreground re-applies `active`.
 */
export function useBeep(active: boolean): void {
  const player = useRef<AudioPlayer | null>(null);
  const activeRef = useRef(active);

  useEffect(() => {
    // Without playsInSilentMode, iOS mutes app sounds when the silent switch is on.
    // mixWithOthers: music from another app keeps playing alongside the beep.
    setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'mixWithOthers' }).catch(() => {
      // If this fails the beep may be muted by the silent switch; the flash still works.
    });

    // Created here (not with useAudioPlayer) because we need to set `loop` on it.
    const beep = createAudioPlayer(BEEP);
    beep.loop = true;
    player.current = beep;

    // Status updates come every 500 ms while playing: stop any loop the light didn't ask for.
    const status = beep.addListener('playbackStatusUpdate', (s) => {
      if (s.playing && !activeRef.current) beep.pause();
    });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') apply(beep, activeRef.current);
    });

    return () => {
      status.remove();
      appState.remove();
      player.current = null;
      beep.pause();
      beep.remove();
      beep.release(); // free the native player now, not whenever JS garbage-collects it
    };
  }, []);

  useEffect(() => {
    activeRef.current = active;
    if (player.current) apply(player.current, active);
  }, [active]);
}
