package com.xitchat.app;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattServer;
import android.bluetooth.BluetoothGattServerCallback;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothStatusCodes;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSObject;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * BLE mesh engine. Lives for the whole process (not the WebView), so the foreground service can keep
 * advertising, scanning, the GATT server and open links alive while the screen is off.
 * BluetoothMeshPlugin is a thin JS bridge over this singleton.
 *
 * Events go through {@link MeshEvents}; complete received messages are buffered there while the
 * app is in the background. Nothing is decrypted here: payloads are opaque signed frames.
 */
public final class BleMeshEngine {
    private static final String TAG = "BleMeshEngine";

    // XitChat Mesh service/characteristic UUIDs (random 128-bit, unique to XitChat).
    static final UUID SERVICE_UUID = UUID.fromString("fbafa745-6600-4797-8baf-6ff2795d2004");
    static final UUID CHARACTERISTIC_UUID = UUID.fromString("e4990458-f65e-4750-a60a-bfb9441030b4");
    // Standard Client Characteristic Configuration Descriptor (enables notifications).
    static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static final int DEFAULT_MTU = 23;
    private static final int REQUESTED_MTU = 517;

    /** Background scan duty cycle: scan this long ... */
    static final long BG_SCAN_ON_MS = 10_000;
    /** ... every this long (Android allows ~5 scan starts per 30 s; this is 1). */
    static final long BG_SCAN_PERIOD_MS = 30_000;

    /** Result of a send: success, or an error message. */
    public interface SendCallback {
        void onResult(boolean success, int frames, String error);
    }

    private static volatile BleMeshEngine instance;

    public static BleMeshEngine get(Context context) {
        BleMeshEngine local = instance;
        if (local == null) {
            synchronized (BleMeshEngine.class) {
                local = instance;
                if (local == null) {
                    local = new BleMeshEngine(context.getApplicationContext());
                    instance = local;
                }
            }
        }
        return local;
    }

    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private BluetoothManager bluetoothManager;
    private BluetoothAdapter bluetoothAdapter;
    private BluetoothLeScanner bluetoothLeScanner;
    private BluetoothLeAdvertiser bluetoothLeAdvertiser;
    private volatile BluetoothGattServer gattServer;

    // GATT callbacks run on binder threads: concurrent collections everywhere.
    private final Map<String, BluetoothGatt> connectedDevices = new ConcurrentHashMap<>();
    private final Map<String, BluetoothDevice> serverConnectedDevices = new ConcurrentHashMap<>();
    private final Set<String> discoveredAddresses = ConcurrentHashMap.newKeySet();
    private final Set<String> connectingDevices = ConcurrentHashMap.newKeySet();
    /** Last outgoing connection attempt per address, for reconnect backoff. */
    private final Map<String, Long> lastConnectAttempt = new ConcurrentHashMap<>();
    static final long RECONNECT_BACKOFF_MS = 15_000;
    private final Map<String, DeviceLink> clientLinks = new ConcurrentHashMap<>();
    private final Map<String, DeviceLink> serverLinks = new ConcurrentHashMap<>();
    private final Map<String, ByteArrayOutputStream> preparedWrites = new ConcurrentHashMap<>();
    private final MeshFrames.Reassembler reassembler = new MeshFrames.Reassembler();

    private volatile boolean isAdvertising = false;
    private volatile boolean advertisingLowPower = false;
    private volatile boolean scanRunning = false;
    /** JS or the service asked for scanning. */
    private volatile boolean wantScan = false;
    /** App not visible: duty-cycle scanning and lower the advertising rate. */
    private volatile boolean background = false;

    private final Runnable bgScanStop = this::bgScanStopTick;
    private final Runnable bgScanStart = this::bgScanStartTick;

    private BleMeshEngine(Context appContext) {
        this.appContext = appContext;
        acquireAdapter();
        MeshEvents.addVisibilityListener(visible -> setBackground(!visible));
    }

    // ------------------------------------------------------------------ hardware

    private void acquireAdapter() {
        try {
            if (bluetoothManager == null) {
                bluetoothManager = (BluetoothManager) appContext.getSystemService(Context.BLUETOOTH_SERVICE);
            }
            if (bluetoothManager != null && bluetoothAdapter == null) {
                bluetoothAdapter = bluetoothManager.getAdapter();
            }
            if (bluetoothAdapter != null) {
                if (bluetoothLeScanner == null) bluetoothLeScanner = bluetoothAdapter.getBluetoothLeScanner();
                if (bluetoothLeAdvertiser == null) bluetoothLeAdvertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
            }
        } catch (Exception e) {
            Log.e(TAG, "Bluetooth init failed", e);
        }
    }

    public boolean hasAdapter() {
        acquireAdapter();
        return bluetoothAdapter != null;
    }

    public boolean isEnabled() {
        try {
            return bluetoothAdapter != null && bluetoothAdapter.isEnabled();
        } catch (SecurityException e) {
            return false;
        }
    }

    public boolean hasScanner() { acquireAdapter(); return bluetoothLeScanner != null; }

    public boolean hasAdvertiser() { acquireAdapter(); return bluetoothLeAdvertiser != null; }

    public boolean isAdvertising() { return isAdvertising; }

    public boolean isScanWanted() { return wantScan; }

    public int discoveredCount() { return discoveredAddresses.size(); }

    /** Distinct peers with an open BLE link in either direction. */
    public int connectedCount() {
        Set<String> all = new HashSet<>(connectedDevices.keySet());
        all.addAll(serverConnectedDevices.keySet());
        return all.size();
    }

    public boolean hasPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return granted(Manifest.permission.BLUETOOTH_SCAN)
                && granted(Manifest.permission.BLUETOOTH_ADVERTISE)
                && granted(Manifest.permission.BLUETOOTH_CONNECT);
        }
        return granted(Manifest.permission.BLUETOOTH)
            && granted(Manifest.permission.BLUETOOTH_ADMIN)
            && granted(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean granted(String permission) {
        return ActivityCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED;
    }

    /** Used by the foreground service: advertise + GATT server + scanning, if allowed. */
    public void ensureRunning() {
        if (!hasPermissions() || !hasAdapter() || !isEnabled()) {
            Log.w(TAG, "ensureRunning skipped (permissions/adapter/enabled missing)");
            return;
        }
        if (!isAdvertising) startAdvertising();
        startScanning();
    }

    // ------------------------------------------------------------------ advertising

    /** Returns null on success, or an error message. */
    public synchronized String startAdvertising() {
        if (!hasPermissions()) return "Missing Bluetooth permissions";
        if (isAdvertising) return null;
        acquireAdapter();
        if (bluetoothLeAdvertiser == null) return "BLE advertising not supported or Bluetooth disabled";
        try {
            advertisingLowPower = background;
            bluetoothLeAdvertiser.startAdvertising(advertiseSettings(advertisingLowPower), advertiseData(),
                scanResponse(), advertiseCallback);
            isAdvertising = true;
            startGattServer();
            return null;
        } catch (Exception e) {
            Log.e(TAG, "Failed to start advertising", e);
            return "Failed to start advertising: " + e.getMessage();
        }
    }

    public synchronized void stopAdvertising() {
        if (bluetoothLeAdvertiser != null && isAdvertising) {
            try { bluetoothLeAdvertiser.stopAdvertising(advertiseCallback); } catch (Exception ignored) {}
        }
        isAdvertising = false;
        if (gattServer != null) {
            try { gattServer.close(); } catch (Exception ignored) {}
            gattServer = null;
        }
        for (DeviceLink link : serverLinks.values()) link.failAll("Advertising stopped");
        serverLinks.clear();
        serverConnectedDevices.clear();
        preparedWrites.clear();
        MeshEvents.notifyStatusChanged();
    }

    /** Restart advertising at a different rate (foreground: low latency, background: balanced). */
    private synchronized void retuneAdvertising() {
        if (!isAdvertising || bluetoothLeAdvertiser == null || advertisingLowPower == background) return;
        try {
            bluetoothLeAdvertiser.stopAdvertising(advertiseCallback);
            advertisingLowPower = background;
            bluetoothLeAdvertiser.startAdvertising(advertiseSettings(advertisingLowPower), advertiseData(),
                scanResponse(), advertiseCallback);
        } catch (Exception e) {
            Log.w(TAG, "Advertising retune failed: " + e.getMessage());
        }
    }

    private static AdvertiseSettings advertiseSettings(boolean lowPower) {
        return new AdvertiseSettings.Builder()
            .setAdvertiseMode(lowPower ? AdvertiseSettings.ADVERTISE_MODE_BALANCED : AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build();
    }

    private static AdvertiseData advertiseData() {
        // Service UUID only: a 128-bit UUID plus the device name exceeds the 31-byte limit.
        return new AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(new ParcelUuid(SERVICE_UUID))
            .build();
    }

    private static AdvertiseData scanResponse() {
        return new AdvertiseData.Builder().setIncludeDeviceName(true).build();
    }

    // ------------------------------------------------------------------ scanning

    /** Returns null on success, or an error message. */
    public String startScanning() {
        if (!hasPermissions()) return "Missing Bluetooth permissions";
        acquireAdapter();
        if (bluetoothLeScanner == null) return "BLE scanning not supported or Bluetooth disabled";
        wantScan = true;
        mainHandler.post(this::applyScanMode);
        return null;
    }

    public void stopScanning() {
        wantScan = false;
        mainHandler.post(this::applyScanMode);
    }

    /** Switch between continuous (foreground) and duty-cycled (background) scanning. */
    public void setBackground(boolean bg) {
        if (background == bg) return;
        background = bg;
        mainHandler.post(() -> {
            applyScanMode();
            retuneAdvertising();
        });
    }

    /** Main thread only. */
    private void applyScanMode() {
        mainHandler.removeCallbacks(bgScanStop);
        mainHandler.removeCallbacks(bgScanStart);
        stopScanInternal();
        if (!wantScan) return;
        if (!background) {
            startScanInternal(ScanSettings.SCAN_MODE_BALANCED);
        } else {
            bgScanStartTick();
        }
    }

    private void bgScanStartTick() {
        if (!wantScan || !background) return;
        startScanInternal(ScanSettings.SCAN_MODE_LOW_POWER);
        mainHandler.postDelayed(bgScanStop, BG_SCAN_ON_MS);
        mainHandler.postDelayed(bgScanStart, BG_SCAN_PERIOD_MS);
    }

    private void bgScanStopTick() {
        if (background) stopScanInternal();
    }

    private void startScanInternal(int mode) {
        if (scanRunning || bluetoothLeScanner == null) return;
        try {
            // Filter on the XitChat service UUID: required for scans to keep running with the screen
            // off, and we never connect to unrelated BLE gadgets.
            List<ScanFilter> filters = Collections.singletonList(
                new ScanFilter.Builder().setServiceUuid(new ParcelUuid(SERVICE_UUID)).build());
            ScanSettings settings = new ScanSettings.Builder().setScanMode(mode).build();
            bluetoothLeScanner.startScan(filters, settings, scanCallback);
            scanRunning = true;
        } catch (SecurityException e) {
            Log.e(TAG, "Scan permission missing", e);
        } catch (Exception e) {
            Log.e(TAG, "Failed to start scan", e);
        }
    }

    private void stopScanInternal() {
        if (!scanRunning || bluetoothLeScanner == null) {
            scanRunning = false;
            return;
        }
        try { bluetoothLeScanner.stopScan(scanCallback); } catch (Exception ignored) {}
        scanRunning = false;
    }

    // ------------------------------------------------------------------ connections

    private void connectToDiscoveredDevice(BluetoothDevice device) {
        if (device == null) return;
        final String address = device.getAddress();
        if (address == null) return;
        if (connectedDevices.containsKey(address) || connectingDevices.contains(address)) return;
        long now = System.currentTimeMillis();
        Long last = lastConnectAttempt.get(address);
        if (last != null && now - last < RECONNECT_BACKOFF_MS) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !granted(Manifest.permission.BLUETOOTH_CONNECT)) return;
        if (lastConnectAttempt.size() > 512) lastConnectAttempt.clear(); // bound memory
        lastConnectAttempt.put(address, now);
        try {
            connectingDevices.add(address);
            device.connectGatt(appContext, false, clientGattCallback, BluetoothDevice.TRANSPORT_LE);
            Log.d(TAG, "Attempting GATT connection to " + address);
        } catch (Exception e) {
            connectingDevices.remove(address);
            Log.e(TAG, "Failed to connect GATT to " + address, e);
        }
    }

    // ------------------------------------------------------------------ sending

    public void send(String deviceId, byte[] payload, SendCallback cb) {
        if (deviceId == null || payload == null) {
            cb.onResult(false, 0, "Missing deviceId or message");
            return;
        }
        if (payload.length > MeshFrames.MAX_MESSAGE_BYTES) {
            cb.onResult(false, 0, "Message too large for Bluetooth mesh (" + payload.length
                + " bytes, max " + MeshFrames.MAX_MESSAGE_BYTES + ")");
            return;
        }
        // CLIENT path: we initiated the connection and write to the peer's characteristic.
        DeviceLink link = clientLinks.get(deviceId);
        if (link == null || !connectedDevices.containsKey(deviceId)) {
            // SERVER path: the remote device connected to US and subscribed to notifications.
            link = serverConnectedDevices.containsKey(deviceId) ? serverLinks.get(deviceId) : null;
        }
        if (link == null) {
            cb.onResult(false, 0, "Device not connected");
            return;
        }
        List<byte[]> frames;
        try {
            frames = MeshFrames.encode(payload, link.maxFrameSize());
        } catch (IllegalArgumentException e) {
            cb.onResult(false, 0, "Cannot frame message: " + e.getMessage());
            return;
        }
        link.enqueue(new OutgoingMessage(frames, cb));
    }

    private void startGattServer() {
        if (bluetoothManager == null || gattServer != null) return;
        try {
            gattServer = bluetoothManager.openGattServer(appContext, gattServerCallback);
        } catch (SecurityException e) {
            Log.e(TAG, "openGattServer permission missing", e);
            return;
        }
        if (gattServer == null) {
            Log.e(TAG, "openGattServer returned null");
            return;
        }
        BluetoothGattService service = new BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY);
        BluetoothGattCharacteristic characteristic = new BluetoothGattCharacteristic(
            CHARACTERISTIC_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE | BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_WRITE);
        BluetoothGattDescriptor cccd = new BluetoothGattDescriptor(
            CCCD_UUID, BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE);
        characteristic.addDescriptor(cccd);
        service.addCharacteristic(characteristic);
        gattServer.addService(service);
    }

    // Outgoing frame queue. Android allows one outstanding GATT operation per connection, so each
    // device has a FIFO; the next frame is sent from the completion callback.

    private static final class OutgoingMessage {
        final List<byte[]> frames;
        final SendCallback cb;
        int next = 0;

        OutgoingMessage(List<byte[]> frames, SendCallback cb) {
            this.frames = frames;
            this.cb = cb;
        }
    }

    private final class DeviceLink {
        final String address;
        final boolean isClient;
        final BluetoothGatt gatt;
        final BluetoothDevice device;
        volatile int mtu = DEFAULT_MTU;
        volatile boolean ready;
        private final ArrayDeque<OutgoingMessage> queue = new ArrayDeque<>();
        private boolean inFlight = false;

        DeviceLink(String address, BluetoothGatt gatt) {
            this.address = address; this.isClient = true; this.gatt = gatt; this.device = null;
        }

        DeviceLink(String address, BluetoothDevice device) {
            this.address = address; this.isClient = false; this.gatt = null; this.device = device;
        }

        int maxFrameSize() {
            return Math.max(MeshFrames.HEADER_SIZE + MeshFrames.MIN_CHUNK_BYTES, mtu - 3);
        }

        void enqueue(OutgoingMessage msg) {
            synchronized (this) { queue.add(msg); }
            pump();
        }

        void markReady() {
            ready = true;
            pump();
        }

        void onFrameComplete(boolean success) {
            OutgoingMessage finished = null;
            boolean failed = false;
            synchronized (this) {
                inFlight = false;
                OutgoingMessage head = queue.peek();
                if (head == null) return;
                if (!success) {
                    queue.poll();
                    finished = head;
                    failed = true;
                } else if (head.next >= head.frames.size()) {
                    queue.poll();
                    finished = head;
                }
            }
            if (finished != null) resolve(finished, !failed);
            pump();
        }

        void pump() {
            while (true) {
                OutgoingMessage head;
                byte[] frame;
                synchronized (this) {
                    if (inFlight || !ready) return;
                    head = queue.peek();
                    if (head == null) return;
                    frame = head.frames.get(head.next);
                    head.next++;
                    inFlight = true;
                }
                if (writeFrame(frame)) return;
                synchronized (this) {
                    inFlight = false;
                    queue.remove(head);
                }
                resolve(head, false);
            }
        }

        void failAll(String reason) {
            List<OutgoingMessage> pending;
            synchronized (this) {
                pending = new ArrayList<>(queue);
                queue.clear();
                inFlight = false;
                ready = false;
            }
            for (OutgoingMessage m : pending) {
                try { m.cb.onResult(false, m.frames.size(), reason); } catch (Exception ignored) {}
            }
        }

        private void resolve(OutgoingMessage m, boolean success) {
            try {
                m.cb.onResult(success, m.frames.size(), success ? null : "BLE write failed to " + address);
            } catch (Exception ignored) {}
        }

        @SuppressWarnings("deprecation")
        private boolean writeFrame(byte[] frame) {
            try {
                if (isClient) {
                    BluetoothGattService service = gatt.getService(SERVICE_UUID);
                    if (service == null) return false;
                    BluetoothGattCharacteristic ch = service.getCharacteristic(CHARACTERISTIC_UUID);
                    if (ch == null) return false;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        return gatt.writeCharacteristic(ch, frame, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
                            == BluetoothStatusCodes.SUCCESS;
                    }
                    ch.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
                    ch.setValue(frame);
                    return gatt.writeCharacteristic(ch);
                } else {
                    BluetoothGattServer server = gattServer;
                    if (server == null) return false;
                    BluetoothGattService service = server.getService(SERVICE_UUID);
                    if (service == null) return false;
                    BluetoothGattCharacteristic ch = service.getCharacteristic(CHARACTERISTIC_UUID);
                    if (ch == null) return false;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        return server.notifyCharacteristicChanged(device, ch, false, frame)
                            == BluetoothStatusCodes.SUCCESS;
                    }
                    ch.setValue(frame);
                    return server.notifyCharacteristicChanged(device, ch, false);
                }
            } catch (SecurityException e) {
                Log.e(TAG, "Missing BLUETOOTH_CONNECT while writing to " + address, e);
                return false;
            } catch (Exception e) {
                Log.e(TAG, "Frame write failed to " + address, e);
                return false;
            }
        }
    }

    /** Feeds one received frame; emits/buffers messageReceived when a message is complete. */
    private void handleIncomingFrame(String deviceId, byte[] frame) {
        if (frame == null) return;
        byte[] complete = reassembler.accept(deviceId, frame, System.currentTimeMillis());
        if (complete == null) return;
        Log.d(TAG, "Received " + complete.length + " bytes from " + deviceId);
        JSObject ret = new JSObject();
        ret.put("deviceId", deviceId);
        ret.put("message", new String(complete, StandardCharsets.UTF_8));
        MeshEvents.emitMessage(MeshEvents.BLE, ret, complete.length);
    }

    @SuppressWarnings("deprecation")
    private void enableNotifications(BluetoothGatt gatt) {
        String deviceId = gatt.getDevice().getAddress();
        DeviceLink link = clientLinks.get(deviceId);
        try {
            BluetoothGattService service = gatt.getService(SERVICE_UUID);
            BluetoothGattCharacteristic ch = service != null ? service.getCharacteristic(CHARACTERISTIC_UUID) : null;
            if (ch == null) {
                Log.w(TAG, "XitChat service not found on " + deviceId);
                return;
            }
            gatt.setCharacteristicNotification(ch, true);
            BluetoothGattDescriptor cccd = ch.getDescriptor(CCCD_UUID);
            if (cccd == null) {
                if (link != null) link.markReady();
                emitDeviceReady(deviceId);
                return;
            }
            boolean started;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                started = gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                    == BluetoothStatusCodes.SUCCESS;
            } else {
                cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                started = gatt.writeDescriptor(cccd);
            }
            if (!started) {
                if (link != null) link.markReady();
                emitDeviceReady(deviceId);
            }
        } catch (SecurityException e) {
            Log.e(TAG, "Missing BLUETOOTH_CONNECT enabling notifications on " + deviceId, e);
        }
    }

    private void emitDeviceReady(String deviceId) {
        JSObject ret = new JSObject();
        ret.put("deviceId", deviceId);
        MeshEvents.emit(MeshEvents.BLE, "deviceReady", ret);
    }

    private static String safeName(BluetoothDevice device) {
        try {
            String n = device.getName();
            return n != null ? n : "Unknown";
        } catch (SecurityException e) {
            return "Unknown";
        }
    }

    // ------------------------------------------------------------------ callbacks

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            Log.d(TAG, "BLE advertising started");
            MeshEvents.emit(MeshEvents.BLE, "advertisingStarted", new JSObject());
        }

        @Override
        public void onStartFailure(int errorCode) {
            Log.e(TAG, "BLE advertising failed: " + errorCode);
            // ALREADY_STARTED (3) is not a failure: we restart advertising when retuning the rate.
            if (errorCode != AdvertiseCallback.ADVERTISE_FAILED_ALREADY_STARTED) isAdvertising = false;
            JSObject ret = new JSObject();
            ret.put("errorCode", errorCode);
            MeshEvents.emit(MeshEvents.BLE, "advertisingFailed", ret);
        }
    };

    private final ScanCallback scanCallback = new ScanCallback() {
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            BluetoothDevice device = result.getDevice();
            if (device == null || device.getAddress() == null) return;
            if (discoveredAddresses.add(device.getAddress())) {
                JSObject ret = new JSObject();
                ret.put("deviceId", device.getAddress());
                ret.put("deviceName", safeName(device));
                ret.put("rssi", result.getRssi());
                MeshEvents.emit(MeshEvents.BLE, "deviceDiscovered", ret);
            }
            // Reconnect whenever the peer is seen and we have no link (peers come and go in the background).
            connectToDiscoveredDevice(device);
        }

        @Override
        public void onScanFailed(int errorCode) {
            Log.e(TAG, "BLE scan failed: " + errorCode);
            scanRunning = false;
            JSObject ret = new JSObject();
            ret.put("errorCode", errorCode);
            MeshEvents.emit(MeshEvents.BLE, "scanFailed", ret);
        }
    };

    private final BluetoothGattCallback clientGattCallback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
            if (gatt == null || gatt.getDevice() == null) return;
            String deviceId = gatt.getDevice().getAddress();
            connectingDevices.remove(deviceId);
            if (newState == BluetoothGatt.STATE_CONNECTED) {
                connectedDevices.put(deviceId, gatt);
                clientLinks.put(deviceId, new DeviceLink(deviceId, gatt));
                // requestMtu -> onMtuChanged -> discoverServices -> enable notifications -> ready.
                boolean mtuRequested = false;
                try { mtuRequested = gatt.requestMtu(REQUESTED_MTU); } catch (SecurityException ignored) {}
                if (!mtuRequested) {
                    try { gatt.discoverServices(); } catch (SecurityException ignored) {}
                }
                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("deviceName", safeName(gatt.getDevice()));
                ret.put("connected", true);
                MeshEvents.emit(MeshEvents.BLE, "deviceConnected", ret);
                MeshEvents.notifyStatusChanged();
            } else if (newState == BluetoothGatt.STATE_DISCONNECTED) {
                connectedDevices.remove(deviceId);
                discoveredAddresses.remove(deviceId); // so a returning peer is reported again
                DeviceLink link = clientLinks.remove(deviceId);
                if (link != null) link.failAll("Device disconnected");
                reassembler.clearSender(deviceId);
                try { gatt.close(); } catch (Exception ignored) {}
                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("connected", false);
                MeshEvents.emit(MeshEvents.BLE, "deviceDisconnected", ret);
                MeshEvents.notifyStatusChanged();
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            DeviceLink link = clientLinks.get(gatt.getDevice().getAddress());
            if (link != null && status == BluetoothGatt.GATT_SUCCESS) link.mtu = mtu;
            try { gatt.discoverServices(); } catch (SecurityException ignored) {}
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt gatt, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            if (status == BluetoothGatt.GATT_SUCCESS) enableNotifications(gatt);
            else Log.w(TAG, "Service discovery failed for " + gatt.getDevice().getAddress() + " status=" + status);
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            String deviceId = gatt.getDevice().getAddress();
            if (CCCD_UUID.equals(descriptor.getUuid())) {
                DeviceLink link = clientLinks.get(deviceId);
                if (link != null) link.markReady();
                emitDeviceReady(deviceId);
            }
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            DeviceLink link = clientLinks.get(gatt.getDevice().getAddress());
            if (link != null) link.onFrameComplete(status == BluetoothGatt.GATT_SUCCESS);
        }

        // API 33+: value delivered directly.
        @Override
        public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value) {
            if (gatt == null || gatt.getDevice() == null) return;
            if (!CHARACTERISTIC_UUID.equals(characteristic.getUuid())) return;
            handleIncomingFrame(gatt.getDevice().getAddress(), value);
        }

        // API < 33 only.
        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return;
            if (gatt == null || gatt.getDevice() == null) return;
            if (!CHARACTERISTIC_UUID.equals(characteristic.getUuid())) return;
            handleIncomingFrame(gatt.getDevice().getAddress(), characteristic.getValue());
        }
    };

    private final BluetoothGattServerCallback gattServerCallback = new BluetoothGattServerCallback() {
        @Override
        public void onConnectionStateChange(BluetoothDevice device, int status, int newState) {
            String deviceId = device.getAddress();
            if (newState == BluetoothGatt.STATE_CONNECTED) {
                serverConnectedDevices.put(deviceId, device);
                serverLinks.put(deviceId, new DeviceLink(deviceId, device));
                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("deviceName", safeName(device));
                ret.put("connected", true);
                MeshEvents.emit(MeshEvents.BLE, "deviceConnected", ret);
                MeshEvents.notifyStatusChanged();
            } else if (newState == BluetoothGatt.STATE_DISCONNECTED) {
                serverConnectedDevices.remove(deviceId);
                DeviceLink link = serverLinks.remove(deviceId);
                if (link != null) link.failAll("Device disconnected");
                preparedWrites.remove(deviceId);
                reassembler.clearSender(deviceId);
                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("connected", false);
                MeshEvents.emit(MeshEvents.BLE, "deviceDisconnected", ret);
                MeshEvents.notifyStatusChanged();
            }
        }

        @Override
        public void onMtuChanged(BluetoothDevice device, int mtu) {
            DeviceLink link = serverLinks.get(device.getAddress());
            if (link != null) link.mtu = mtu;
        }

        @Override
        public void onCharacteristicWriteRequest(BluetoothDevice device, int requestId,
                                                 BluetoothGattCharacteristic characteristic,
                                                 boolean preparedWrite, boolean responseNeeded,
                                                 int offset, byte[] value) {
            boolean ours = characteristic != null && CHARACTERISTIC_UUID.equals(characteristic.getUuid());
            if (ours && value != null) {
                String deviceId = device.getAddress();
                if (preparedWrite) {
                    ByteArrayOutputStream buf = preparedWrites.get(deviceId);
                    if (buf == null) {
                        buf = new ByteArrayOutputStream();
                        preparedWrites.put(deviceId, buf);
                    }
                    if (buf.size() + value.length <= MeshFrames.MAX_MESSAGE_BYTES) {
                        buf.write(value, 0, value.length);
                    } else {
                        preparedWrites.remove(deviceId);
                    }
                } else {
                    handleIncomingFrame(deviceId, value);
                }
            }
            if (responseNeeded) {
                safeSendResponse(device, requestId, ours ? BluetoothGatt.GATT_SUCCESS : BluetoothGatt.GATT_FAILURE, offset, value);
            }
        }

        @Override
        public void onExecuteWrite(BluetoothDevice device, int requestId, boolean execute) {
            ByteArrayOutputStream buf = preparedWrites.remove(device.getAddress());
            if (execute && buf != null) handleIncomingFrame(device.getAddress(), buf.toByteArray());
            safeSendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null);
        }

        @Override
        public void onDescriptorWriteRequest(BluetoothDevice device, int requestId,
                                             BluetoothGattDescriptor descriptor,
                                             boolean preparedWrite, boolean responseNeeded,
                                             int offset, byte[] value) {
            boolean ok = descriptor != null && CCCD_UUID.equals(descriptor.getUuid());
            if (ok) {
                DeviceLink link = serverLinks.get(device.getAddress());
                boolean enabled = value != null && value.length >= 1 && (value[0] & 0x01) != 0;
                if (link != null) {
                    if (enabled) link.markReady(); else link.ready = false;
                }
                if (enabled) emitDeviceReady(device.getAddress());
            }
            if (responseNeeded) {
                safeSendResponse(device, requestId, ok ? BluetoothGatt.GATT_SUCCESS : BluetoothGatt.GATT_FAILURE, offset, value);
            }
        }

        @Override
        public void onDescriptorReadRequest(BluetoothDevice device, int requestId, int offset,
                                            BluetoothGattDescriptor descriptor) {
            DeviceLink link = serverLinks.get(device.getAddress());
            byte[] value = (link != null && link.ready)
                ? BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                : BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE;
            safeSendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, value);
        }

        @Override
        public void onNotificationSent(BluetoothDevice device, int status) {
            DeviceLink link = serverLinks.get(device.getAddress());
            if (link != null) link.onFrameComplete(status == BluetoothGatt.GATT_SUCCESS);
        }
    };

    private void safeSendResponse(BluetoothDevice device, int requestId, int status, int offset, byte[] value) {
        BluetoothGattServer server = gattServer;
        if (server == null) return;
        try {
            server.sendResponse(device, requestId, status, offset, value);
        } catch (SecurityException e) {
            Log.e(TAG, "Missing BLUETOOTH_CONNECT for sendResponse", e);
        }
    }
}
