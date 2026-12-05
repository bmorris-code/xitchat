// Bridge to the native Android mesh foreground service (MeshServicePlugin.java).
//
// The service keeps the Bluetooth LE + Wi-Fi Direct engines alive while the app is
// backgrounded or the screen is off, and buffers incoming frames (opaque, never
// decrypted natively) until the app resumes. On web/iOS every call is a no-op.

import { Capacitor, registerPlugin } from '@capacitor/core';

export interface MeshServiceStatus {
  /** Foreground service currently running. */
  running: boolean;
  /** User preference "Keep mesh running in background" (default true). */
  enabled: boolean;
  /** Connected BLE + Wi-Fi Direct peers. */
  nearby: number;
  /** Frames buffered while the app was in the background. */
  waiting: number;
}

interface MeshServicePlugin {
  start(): Promise<MeshServiceStatus>;
  stop(): Promise<MeshServiceStatus>;
  startIfEnabled(): Promise<MeshServiceStatus & { started?: boolean; reason?: string }>;
  status(): Promise<MeshServiceStatus>;
  requestNotificationPermission(): Promise<{ granted: boolean }>;
}

const OFF: MeshServiceStatus = { running: false, enabled: false, nearby: 0, waiting: 0 };

let plugin: MeshServicePlugin | null = null;

function native(): MeshServicePlugin | null {
  if (!meshService.isSupported()) return null;
  if (!plugin) plugin = registerPlugin<MeshServicePlugin>('MeshService');
  return plugin;
}

export const meshService = {
  /** True only on the native Android app — the toggle is hidden everywhere else. */
  isSupported(): boolean {
    try {
      return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    } catch {
      return false;
    }
  },

  /** Turn the background mesh on (persists the preference) and start the service. */
  async start(): Promise<MeshServiceStatus> {
    const p = native();
    if (!p) return OFF;
    await this.requestNotificationPermission();
    try {
      return await p.start();
    } catch (e) {
      console.warn('[meshService] start failed:', e);
      return this.status();
    }
  },

  /** Turn the background mesh off (persists the preference) and stop the service. */
  async stop(): Promise<MeshServiceStatus> {
    const p = native();
    if (!p) return OFF;
    try {
      return await p.stop();
    } catch (e) {
      console.warn('[meshService] stop failed:', e);
      return this.status();
    }
  },

  /**
   * Start the service if the user hasn't switched it off and Bluetooth permissions are
   * granted. Safe to call repeatedly (e.g. on every launch after mesh init).
   */
  async startIfEnabled(): Promise<boolean> {
    const p = native();
    if (!p) return false;
    try {
      const s = await p.startIfEnabled();
      if (s.enabled) await this.requestNotificationPermission();
      return !!s.running;
    } catch (e) {
      console.warn('[meshService] startIfEnabled failed:', e);
      return false;
    }
  },

  async status(): Promise<MeshServiceStatus> {
    const p = native();
    if (!p) return OFF;
    try {
      return await p.status();
    } catch {
      return OFF;
    }
  },

  /**
   * Android 13+: POST_NOTIFICATIONS. The service still runs if denied — the
   * notification just isn't shown in the shade (it still appears in Task Manager).
   */
  async requestNotificationPermission(): Promise<boolean> {
    const p = native();
    if (!p) return false;
    try {
      const { granted } = await p.requestNotificationPermission();
      return granted;
    } catch {
      return false;
    }
  },
};
