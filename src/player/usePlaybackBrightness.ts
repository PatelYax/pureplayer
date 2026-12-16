import { useEffect, useRef, useState } from 'react';
import { getBrightnessAsync, restoreSystemBrightnessAsync, setBrightnessAsync } from 'expo-brightness';

const minimum = 0.05;
let savedPlayerBrightness: number | null = null;

function readPersistedBrightness(): Promise<number | null> {
  if (savedPlayerBrightness !== null) {
    return Promise.resolve(savedPlayerBrightness);
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('expo-file-system/legacy') as {
      documentDirectory?: string | null;
      readAsStringAsync?: (uri: string) => Promise<string>;
    };
    if (!fs?.documentDirectory || !fs?.readAsStringAsync) return Promise.resolve(null);
    return fs
      .readAsStringAsync(`${fs.documentDirectory}pureplayer_brightness.txt`)
      .then((raw) => {
        const parsed = Number(raw.trim());
        if (Number.isFinite(parsed) && parsed >= minimum && parsed <= 1) {
          savedPlayerBrightness = parsed;
          return parsed;
        }
        return null;
      })
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function writePersistedBrightness(level: number): void {
  savedPlayerBrightness = level;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('expo-file-system/legacy') as {
      documentDirectory?: string | null;
      writeAsStringAsync?: (uri: string, content: string) => Promise<void>;
    };
    if (!fs?.documentDirectory || !fs?.writeAsStringAsync) return;
    void fs
      .writeAsStringAsync(`${fs.documentDirectory}pureplayer_brightness.txt`, String(level))
      .catch(() => {});
  } catch {}
}

export function usePlaybackBrightness(enabled: boolean) {
  const [value, setValue] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const apply = useRef<((level: number) => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let changed = false;
    let pending: number | null = null;
    let write: Promise<void> | null = null;

    async function initBrightness() {
      const persisted = await readPersistedBrightness();
      if (!active) return;

      if (persisted !== null) {
        setValue(persisted);
        try {
          await setBrightnessAsync(persisted);
          changed = true;
        } catch {}
        return;
      }

      try {
        const level = await getBrightnessAsync();
        if (active) setValue(Math.max(minimum, level));
      } catch (cause: unknown) {
        if (active) setError('Screen brightness is unavailable.');
        console.warn('PurePlayer could not read screen brightness.', cause);
      }
    }

    void initBrightness();

    async function flush() {
      while (active && pending !== null) {
        const level = pending;
        pending = null;
        try {
          await setBrightnessAsync(level);
          changed = true;
          writePersistedBrightness(level);
        } catch (cause) {
          if (active) {
            setError('Could not adjust screen brightness.');
            setValue(null);
          }
          pending = null;
          console.warn('PurePlayer could not set screen brightness.', cause);
        }
      }
    }

    apply.current = (level) => {
      const clamped = Math.min(1, Math.max(minimum, level));
      pending = clamped;
      setValue(clamped);
      write ??= flush().finally(() => { write = null; });
    };

    return () => {
      active = false;
      apply.current = null;
      void (write ?? Promise.resolve()).then(async () => {
        if (changed) await restoreSystemBrightnessAsync();
      }).catch((cause: unknown) => {
        console.warn('PurePlayer could not restore screen brightness.', cause);
      });
    };
  }, [enabled]);

  return { value, error, setLevel: (level: number) => apply.current?.(level) };
}
