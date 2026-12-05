package com.xitchat.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * Keeps the offline mesh (BLE + Wi-Fi Direct) alive with the screen off / app in the background,
 * like BitChat. Foreground service type: connectedDevice.
 *
 * - Owns nothing itself: it keeps the process alive and tells the process-wide engines to run.
 * - Shows a low-priority ongoing notification "XitChat mesh active · N nearby" with a Stop action.
 * - Started only while the app is visible or from a user action (Android 12+/14+ background start
 *   restrictions); never via WorkManager (Android 16 job quotas would throttle it).
 * - Frames received while the WebView is suspended are buffered by MeshEvents (opaque, never decrypted)
 *   and delivered to JS when the app is visible again.
 */
public class MeshForegroundService extends Service {
    private static final String TAG = "MeshFgService";

    public static final String ACTION_START = "com.xitchat.app.mesh.START";
    public static final String ACTION_STOP = "com.xitchat.app.mesh.STOP";

    static final String CHANNEL_ID = "xitchat_mesh";
    static final int NOTIFICATION_ID = 0x4D45; // "ME"

    static final String PREFS = "xitchat_mesh";
    static final String PREF_KEEP_ALIVE = "keepAlive";

    private static volatile boolean running = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable statusListener = () -> mainHandler.post(this::refreshNotification);
    private int lastNearby = -1;
    private int lastWaiting = -1;

    public static boolean isRunning() {
        return running;
    }

    public static boolean isKeepAliveEnabled(Context context) {
        // Default on: the toggle in Profile is shown on Android only.
        return prefs(context).getBoolean(PREF_KEEP_ALIVE, true);
    }

    public static void setKeepAliveEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(PREF_KEEP_ALIVE, enabled).apply();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /**
     * Start from a visible Activity / user action only. Returns null on success, or a reason.
     * Android 12+ forbids starting a foreground service from the background (with narrow exemptions).
     */
    public static String start(Context context) {
        if (!MeshEvents.isAppVisible()) return "XitChat must be open to start background mesh";
        Intent intent = new Intent(context, MeshForegroundService.class).setAction(ACTION_START);
        try {
            ContextCompat.startForegroundService(context, intent);
            return null;
        } catch (Exception e) {
            // ForegroundServiceStartNotAllowedException (API 31+) or SecurityException.
            Log.w(TAG, "Could not start mesh service: " + e.getMessage());
            return "Could not start background mesh: " + e.getMessage();
        }
    }

    public static void stop(Context context) {
        try {
            context.stopService(new Intent(context, MeshForegroundService.class));
        } catch (Exception ignored) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            // User tapped "Stop" in the notification: turn background mesh off until re-enabled.
            setKeepAliveEnabled(this, false);
            stopSelfCleanly();
            return START_NOT_STICKY;
        }

        try {
            Notification n = buildNotification(0, 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Exception e) {
            // e.g. ForegroundServiceStartNotAllowedException on a sticky restart from the background,
            // or SecurityException if the connectedDevice prerequisites are missing.
            Log.w(TAG, "startForeground failed: " + e.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }

        running = true;
        MeshEvents.addStatusListener(statusListener);

        // Bring the engines up (no-ops for anything already running or not permitted).
        try { BleMeshEngine.get(this).ensureRunning(); } catch (Exception e) { Log.w(TAG, "BLE start: " + e.getMessage()); }
        try { WifiMeshEngine.get(this).ensureRunning(); } catch (Exception e) { Log.w(TAG, "Wi-Fi start: " + e.getMessage()); }
        // Background duty cycle follows actual visibility.
        BleMeshEngine.get(this).setBackground(!MeshEvents.isAppVisible());

        refreshNotification();
        // Not sticky: a restart after the system kills us would be a background FGS start, which
        // Android 12+ blocks. The app restarts the service the next time it is opened.
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        MeshEvents.removeStatusListener(statusListener);
        mainHandler.removeCallbacksAndMessages(null);
        // If nobody is looking, stop radio work so the mesh doesn't drain the battery unattended.
        if (!MeshEvents.isAppVisible()) {
            try { BleMeshEngine.get(this).stopScanning(); } catch (Exception ignored) {}
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopSelfCleanly() {
        running = false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {}
        stopSelf();
    }

    // ------------------------------------------------------------------ notification

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Offline mesh",
            NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shown while XitChat keeps Bluetooth and Wi-Fi Direct running for offline messages");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private void refreshNotification() {
        if (!running) return;
        int nearby = 0;
        try { nearby += BleMeshEngine.get(this).connectedCount(); } catch (Exception ignored) {}
        try { nearby += WifiMeshEngine.get(this).connectedCount(); } catch (Exception ignored) {}
        int waiting = MeshEvents.inboxSize();
        if (nearby == lastNearby && waiting == lastWaiting) return;
        lastNearby = nearby;
        lastWaiting = waiting;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        try {
            nm.notify(NOTIFICATION_ID, buildNotification(nearby, waiting));
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS denied: the service still runs; the system shows it in the task manager.
        }
    }

    private Notification buildNotification(int nearby, int waiting) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT
            | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);

        Intent open = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open, piFlags);

        Intent stop = new Intent(this, MeshForegroundService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop, piFlags);

        String text = "XitChat mesh active · " + nearby + " nearby";
        if (waiting > 0) text += " · " + waiting + " message" + (waiting == 1 ? "" : "s") + " waiting";

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("XitChat")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openPi)
            .addAction(0, "Stop", stopPi)
            .build();
    }
}
