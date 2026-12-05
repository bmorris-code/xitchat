// Data saver: when ON, images and video are not loaded until the user taps
// them. Default OFF. Persisted per device. Components read it with
// useDataSaver() (see components/MediaGate.tsx for the tap-to-load wrapper).

import { useEffect, useState } from 'react';

const KEY = 'xitchat_data_saver_v1';
const EVENT = 'dataSaverChanged';

export const dataSaver = {
  isEnabled(): boolean {
    try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
  },
  setEnabled(on: boolean) {
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* best effort */ }
    try { window.dispatchEvent(new CustomEvent(EVENT, { detail: on })); } catch { /* non-browser */ }
  },
  /** Subscribe to changes (this tab and other tabs). Returns an unsubscribe fn. */
  subscribe(cb: (on: boolean) => void): () => void {
    const onLocal = () => cb(dataSaver.isEnabled());
    const onStorage = (e: StorageEvent) => { if (e.key === KEY) cb(dataSaver.isEnabled()); };
    window.addEventListener(EVENT, onLocal);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(EVENT, onLocal);
      window.removeEventListener('storage', onStorage);
    };
  }
};

/** React hook: current data-saver state, re-renders on change. */
export function useDataSaver(): boolean {
  const [on, setOn] = useState<boolean>(() => dataSaver.isEnabled());
  useEffect(() => dataSaver.subscribe(setOn), []);
  return on;
}
