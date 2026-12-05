package com.xitchat.app;

import android.util.Log;

import com.getcapacitor.JSObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Event bus between the long-lived mesh engines (owned by the process / foreground service)
 * and the Capacitor plugins (which come and go with the WebView/Activity).
 *
 * - Plugins attach a {@link Sink} per source ("ble", "wifi") when they load and detach on destroy.
 * - State events (discovered, connected, ...) go straight to the attached sink, or are dropped when
 *   no WebView is attached: the JS side re-reads state when it comes back.
 * - Complete received messages are NEVER dropped while the app is in the background: they go to a
 *   bounded store-and-forward inbox and are delivered as the same 'messageReceived' payloads when the
 *   app is visible again. Frames are opaque here; nothing is decrypted or parsed natively.
 */
public final class MeshEvents {
    private static final String TAG = "MeshEvents";

    public static final String BLE = "ble";
    public static final String WIFI = "wifi";

    /** Inbox bounds: enough for a long screen-off period without unbounded memory. */
    static final int INBOX_MAX_ENTRIES = 500;
    static final long INBOX_MAX_BYTES = 5L * 1024 * 1024;
    static final long INBOX_TTL_MS = 24L * 60 * 60 * 1000;

    public interface Sink {
        void emit(String event, JSObject data);
    }

    private static final Map<String, Sink> sinks = new ConcurrentHashMap<>();
    private static final List<Runnable> statusListeners = new CopyOnWriteArrayList<>();
    private static final List<VisibilityListener> visibilityListeners = new CopyOnWriteArrayList<>();
    private static volatile boolean appVisible = false;

    public interface VisibilityListener {
        void onVisibilityChanged(boolean visible);
    }

    private static final class Entry {
        final String source;
        final JSObject data;
        final long receivedAt;
        final long bytes;

        Entry(String source, JSObject data, long receivedAt, long bytes) {
            this.source = source;
            this.data = data;
            this.receivedAt = receivedAt;
            this.bytes = bytes;
        }
    }

    private static final ArrayDeque<Entry> inbox = new ArrayDeque<>();
    private static long inboxBytes = 0;

    private MeshEvents() {}

    // ---------------------------------------------------------------- sinks

    public static void attach(String source, Sink sink) {
        sinks.put(source, sink);
        if (appVisible) flushInbox();
    }

    /** Detach only if this sink is still the attached one (a newer plugin instance may have replaced it). */
    public static void detach(String source, Sink sink) {
        sinks.remove(source, sink);
    }

    /** State event: delivered to the attached sink, dropped if none. */
    public static void emit(String source, String event, JSObject data) {
        Sink s = sinks.get(source);
        if (s == null) return;
        try {
            s.emit(event, data);
        } catch (Exception e) {
            Log.w(TAG, "Sink failed for " + source + "/" + event + ": " + e.getMessage());
        }
    }

    /**
     * A complete received message. Delivered now if the app is visible and a sink is attached,
     * otherwise buffered in the inbox (bounded by count, bytes and age).
     */
    public static void emitMessage(String source, JSObject data, long bytes) {
        Sink s = sinks.get(source);
        if (appVisible && s != null) {
            try {
                s.emit("messageReceived", data);
                return;
            } catch (Exception e) {
                Log.w(TAG, "Live delivery failed, buffering: " + e.getMessage());
            }
        }
        synchronized (inbox) {
            long now = System.currentTimeMillis();
            pruneLocked(now);
            inbox.addLast(new Entry(source, data, now, Math.max(0, bytes)));
            inboxBytes += Math.max(0, bytes);
            // Evict oldest until within bounds (the newest message is always kept).
            while ((inbox.size() > INBOX_MAX_ENTRIES || inboxBytes > INBOX_MAX_BYTES) && inbox.size() > 1) {
                Entry old = inbox.pollFirst();
                if (old != null) inboxBytes -= old.bytes;
            }
        }
        notifyStatusChanged();
    }

    /** Deliver buffered messages to attached sinks, oldest first. Undeliverable ones stay buffered. */
    public static void flushInbox() {
        List<Entry> deliver = new ArrayList<>();
        synchronized (inbox) {
            pruneLocked(System.currentTimeMillis());
            Iterator<Entry> it = inbox.iterator();
            while (it.hasNext()) {
                Entry e = it.next();
                if (sinks.get(e.source) != null) {
                    deliver.add(e);
                    it.remove();
                    inboxBytes -= e.bytes;
                }
            }
        }
        for (Entry e : deliver) {
            Sink s = sinks.get(e.source);
            if (s == null) continue;
            try {
                s.emit("messageReceived", e.data);
            } catch (Exception ex) {
                Log.w(TAG, "Inbox delivery failed: " + ex.getMessage());
            }
        }
        if (!deliver.isEmpty()) {
            Log.d(TAG, "Delivered " + deliver.size() + " buffered message(s)");
            notifyStatusChanged();
        }
    }

    public static int inboxSize() {
        synchronized (inbox) {
            pruneLocked(System.currentTimeMillis());
            return inbox.size();
        }
    }

    private static void pruneLocked(long now) {
        while (!inbox.isEmpty() && now - inbox.peekFirst().receivedAt > INBOX_TTL_MS) {
            Entry old = inbox.pollFirst();
            if (old != null) inboxBytes -= old.bytes;
        }
    }

    // ---------------------------------------------------------------- app visibility

    public static boolean isAppVisible() {
        return appVisible;
    }

    /** Called by MainActivity on resume / pause. */
    public static void setAppVisible(boolean visible) {
        if (appVisible == visible) return;
        appVisible = visible;
        for (VisibilityListener l : visibilityListeners) {
            try { l.onVisibilityChanged(visible); } catch (Exception ignored) {}
        }
        if (visible) flushInbox();
    }

    public static void addVisibilityListener(VisibilityListener l) {
        if (!visibilityListeners.contains(l)) visibilityListeners.add(l);
    }

    // ---------------------------------------------------------------- status (notification text)

    public static void addStatusListener(Runnable r) {
        if (!statusListeners.contains(r)) statusListeners.add(r);
    }

    public static void removeStatusListener(Runnable r) {
        statusListeners.remove(r);
    }

    public static void notifyStatusChanged() {
        for (Runnable r : statusListeners) {
            try { r.run(); } catch (Exception ignored) {}
        }
    }

    // ---------------------------------------------------------------- test hooks

    /** Test-only: clears inbox, sinks and visibility. */
    static void resetForTests() {
        synchronized (inbox) {
            inbox.clear();
            inboxBytes = 0;
        }
        sinks.clear();
        statusListeners.clear();
        visibilityListeners.clear();
        appVisible = false;
    }

    static long inboxBytesForTests() {
        synchronized (inbox) {
            return inboxBytes;
        }
    }
}
