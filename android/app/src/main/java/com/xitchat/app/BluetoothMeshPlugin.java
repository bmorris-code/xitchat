package com.xitchat.app;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattServer;
import android.bluetooth.BluetoothGattServerCallback;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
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
import android.os.ParcelUuid;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.PermissionState;

import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothStatusCodes;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

@CapacitorPlugin(
    name = "BluetoothMesh",
    permissions = {
        @Permission(strings = {Manifest.permission.BLUETOOTH}, alias = "bluetooth"),
        @Permission(strings = {Manifest.permission.BLUETOOTH_ADMIN}, alias = "bluetoothAdmin"),
        @Permission(strings = {Manifest.permission.BLUETOOTH_SCAN}, alias = "bluetoothScan"),
        @Permission(strings = {Manifest.permission.BLUETOOTH_ADVERTISE}, alias = "bluetoothAdvertise"),
        @Permission(strings = {Manifest.permission.BLUETOOTH_CONNECT}, alias = "bluetoothConnect"),
        @Permission(strings = {Manifest.permission.ACCESS_FINE_LOCATION}, alias = "location")
    }
)
public class BluetoothMeshPlugin extends Plugin {
    private static final String TAG = "BluetoothMeshPlugin";
    
    // XitChat Mesh service/characteristic UUIDs (random 128-bit, unique to XitChat).
    // The old 0000ffe0/ffe1 pair is the generic HM-10 serial UUID used by many unrelated BLE gadgets.
    // NOTE: changing these means app versions before this change cannot talk to newer ones over BLE.
    private static final UUID SERVICE_UUID = UUID.fromString("fbafa745-6600-4797-8baf-6ff2795d2004");
    private static final UUID CHARACTERISTIC_UUID = UUID.fromString("e4990458-f65e-4750-a60a-bfb9441030b4");
    // Standard Client Characteristic Configuration Descriptor (enables notifications).
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static final int DEFAULT_MTU = 23;
    private static final int REQUESTED_MTU = 517;
    
    private BluetoothManager bluetoothManager;
    private BluetoothAdapter bluetoothAdapter;
    private BluetoothLeScanner bluetoothLeScanner;
    private BluetoothLeAdvertiser bluetoothLeAdvertiser;
    private volatile BluetoothGattServer gattServer;

    // GATT callbacks run on binder threads, plugin methods on the plugin thread: use concurrent collections.
    private final Map<String, BluetoothGatt> connectedDevices = new ConcurrentHashMap<>();
    // Devices that connected TO our GATT server (we didn't initiate the connection)
    private final Map<String, BluetoothDevice> serverConnectedDevices = new ConcurrentHashMap<>();
    private final List<BluetoothDevice> discoveredDevices = new CopyOnWriteArrayList<>();
    private final Set<String> connectingDevices = ConcurrentHashMap.newKeySet();

    // Per-device link state: negotiated MTU, outgoing frame queue, readiness.
    private final Map<String, DeviceLink> clientLinks = new ConcurrentHashMap<>();
    private final Map<String, DeviceLink> serverLinks = new ConcurrentHashMap<>();
    // Prepared (long) writes buffered per device until onExecuteWrite.
    private final Map<String, ByteArrayOutputStream> preparedWrites = new ConcurrentHashMap<>();
    private final MeshFrames.Reassembler reassembler = new MeshFrames.Reassembler();

    private volatile boolean isScanning = false;
    private volatile boolean isAdvertising = false;

    @Override
    public void load() {
        try {
            bluetoothManager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
            if (bluetoothManager != null) {
                bluetoothAdapter = bluetoothManager.getAdapter();
                
                if (bluetoothAdapter != null) {
                    bluetoothLeScanner = bluetoothAdapter.getBluetoothLeScanner();
                    bluetoothLeAdvertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
                }
            }
            
            Log.d(TAG, "BluetoothMeshPlugin loaded successfully");
        } catch (Exception e) {
            Log.e(TAG, "Error loading BluetoothMeshPlugin", e);
            // Don't crash the app, just log the error
        }
    }

    @PluginMethod
    public void initialize(PluginCall call) {
        Log.d(TAG, "initialize() called");
        
        // 1. Ensure we have the Bluetooth Adapter (re-acquire if needed)
        if (bluetoothAdapter == null) {
            Log.d(TAG, "Bluetooth adapter null, attempting to re-acquire...");
            bluetoothManager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
            if (bluetoothManager != null) {
                bluetoothAdapter = bluetoothManager.getAdapter();
                if (bluetoothAdapter != null) {
                    Log.d(TAG, "Bluetooth adapter re-acquired successfully");
                }
            }
        }

        // 2. Check for Permissions (Android 12+ requires runtime prompts)
        if (checkPermissions()) {
            Log.d(TAG, "All permissions already granted, checking hardware...");
            checkHardwareAndResolve(call);
        } else {
            Log.d(TAG, "Permissions not granted, requesting...");
            // Request all relevant aliases defined in @CapacitorPlugin
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Android 12+: BLUETOOTH_SCAN / CONNECT / ADVERTISE are runtime permissions
                requestPermissionForAliases(
                    new String[]{"bluetoothScan", "bluetoothConnect", "bluetoothAdvertise"},
                    call, "checkHardwareCallback");
            } else {
                // Android < 12: legacy BLUETOOTH / BLUETOOTH_ADMIN + location are runtime permissions
                requestPermissionForAliases(
                    new String[]{"bluetooth", "bluetoothAdmin", "location"},
                    call, "checkHardwareLegacyCallback");
            }
        }
    }

    // Callback for Android 12+ permission dialog
    @PermissionCallback
    private void checkHardwareCallback(PluginCall call) {
        if (getPermissionState("bluetoothScan") == PermissionState.GRANTED &&
            getPermissionState("bluetoothConnect") == PermissionState.GRANTED &&
            getPermissionState("bluetoothAdvertise") == PermissionState.GRANTED) {
            checkHardwareAndResolve(call);
        } else {
            call.reject("Bluetooth permissions are required for Mesh networking");
        }
    }

    // Callback for Android < 12 permission dialog
    @PermissionCallback
    private void checkHardwareLegacyCallback(PluginCall call) {
        if (getPermissionState("bluetooth") == PermissionState.GRANTED &&
            getPermissionState("bluetoothAdmin") == PermissionState.GRANTED &&
            getPermissionState("location") == PermissionState.GRANTED) {
            checkHardwareAndResolve(call);
        } else {
            call.reject("Bluetooth permissions are required for Mesh networking");
        }
    }

    private void checkHardwareAndResolve(PluginCall call) {
        // Final check for Bluetooth adapter
        if (bluetoothAdapter == null) {
            Log.e(TAG, "Bluetooth adapter is null after re-acquisition attempt");
            call.reject("Bluetooth not supported on this device");
            return;
        }

        // Check if Bluetooth is enabled
        if (!bluetoothAdapter.isEnabled()) {
            Log.w(TAG, "Bluetooth is disabled, attempting to enable...");
            // Note: On Android 12+, we cannot programmatically enable Bluetooth
            // User must enable it manually, but we can provide a clear error message
            call.reject("Bluetooth is not enabled. Please turn on Bluetooth in device settings.");
            return;
        }

        // Re-initialize scanner and advertiser if needed
        if (bluetoothLeScanner == null || bluetoothLeAdvertiser == null) {
            Log.d(TAG, "Re-initializing scanner and advertiser...");
            bluetoothLeScanner = bluetoothAdapter.getBluetoothLeScanner();
            bluetoothLeAdvertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
        }

        Log.d(TAG, "Bluetooth hardware check passed");
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("message", "Bluetooth mesh initialized and permissions granted");
        ret.put("bluetoothEnabled", bluetoothAdapter.isEnabled());
        ret.put("hasScanner", bluetoothLeScanner != null);
        ret.put("hasAdvertiser", bluetoothLeAdvertiser != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void startAdvertising(PluginCall call) {
        if (!checkPermissions()) {
            call.reject("Missing Bluetooth permissions");
            return;
        }

        if (isAdvertising) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("advertising", true);
            call.resolve(ret);
            return;
        }

        // Re-check hardware if null
        if (bluetoothLeAdvertiser == null) {
            if (bluetoothAdapter == null) {
                bluetoothManager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
                if (bluetoothManager != null) {
                    bluetoothAdapter = bluetoothManager.getAdapter();
                }
            }
            if (bluetoothAdapter != null) {
                bluetoothLeAdvertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
            }
        }
        
        if (bluetoothLeAdvertiser == null) {
            call.reject("BLE advertising not supported or Bluetooth disabled");
            return;
        }
        
        String deviceName = call.getString("deviceName", "XitChat-Node");
        String deviceId = call.getString("deviceId", "unknown");
        
        AdvertiseSettings settings = new AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build();
        
        // setIncludeDeviceName(true) + 128-bit UUID exceeds the 31-byte BLE advertising limit
        // (ADVERTISE_FAILED_DATA_TOO_LARGE). Keep the primary packet lean — service UUID only.
        AdvertiseData data = new AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(new ParcelUuid(SERVICE_UUID))
            .build();

        // Scan response carries the human-readable name without eating primary packet budget.
        AdvertiseData scanResponse = new AdvertiseData.Builder()
            .setIncludeDeviceName(true)
            .build();
        
        try {
            bluetoothLeAdvertiser.startAdvertising(settings, data, scanResponse, advertiseCallback);
            isAdvertising = true;
            
            // Start GATT server
            startGattServer();
            
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("advertising", true);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "Failed to start advertising", e);
            call.reject("Failed to start advertising: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopAdvertising(PluginCall call) {
        if (bluetoothLeAdvertiser != null && isAdvertising) {
            bluetoothLeAdvertiser.stopAdvertising(advertiseCallback);
            isAdvertising = false;
        }
        
        if (gattServer != null) {
            try { gattServer.close(); } catch (Exception ignored) {}
            gattServer = null;
        }
        for (DeviceLink link : serverLinks.values()) link.failAll("Advertising stopped");
        serverLinks.clear();
        serverConnectedDevices.clear();
        preparedWrites.clear();
        
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("advertising", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void startScanning(PluginCall call) {
        if (!checkPermissions()) {
            call.reject("Missing Bluetooth permissions");
            return;
        }

        if (isScanning) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("scanning", true);
            call.resolve(ret);
            return;
        }

        // Re-check hardware if null (e.g. if permissions were granted after load)
        if (bluetoothLeScanner == null || bluetoothLeAdvertiser == null) {
            if (bluetoothAdapter == null) {
                bluetoothManager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
                if (bluetoothManager != null) {
                    bluetoothAdapter = bluetoothManager.getAdapter();
                }
            }
            if (bluetoothAdapter != null) {
                bluetoothLeScanner = bluetoothAdapter.getBluetoothLeScanner();
                bluetoothLeAdvertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
            }
        }
        
        if (bluetoothLeScanner == null) {
            call.reject("BLE scanning not supported or Bluetooth disabled");
            return;
        }
        
        discoveredDevices.clear();
        try {
            // Only report/connect to XitChat nodes, never to every BLE gadget nearby.
            List<ScanFilter> filters = java.util.Collections.singletonList(
                new ScanFilter.Builder().setServiceUuid(new ParcelUuid(SERVICE_UUID)).build());
            ScanSettings scanSettings = new ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_BALANCED)
                .build();
            bluetoothLeScanner.startScan(filters, scanSettings, scanCallback);
            isScanning = true;
            
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("scanning", true);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "Failed to start scan", e);
            call.reject("Failed to start scan: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopScanning(PluginCall call) {
        if (bluetoothLeScanner != null && isScanning) {
            bluetoothLeScanner.stopScan(scanCallback);
            isScanning = false;
        }
        
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("scanning", false);
        call.resolve(ret);
    }

    private void connectToDiscoveredDevice(BluetoothDevice device) {
        if (device == null) return;
        final String address = device.getAddress();
        if (address == null) return;
        if (connectedDevices.containsKey(address) || connectingDevices.contains(address)) return;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        try {
            connectingDevices.add(address);
            device.connectGatt(getContext(), false, clientGattCallback, BluetoothDevice.TRANSPORT_LE);
            Log.d(TAG, "Attempting GATT connection to " + address);
        } catch (Exception e) {
            connectingDevices.remove(address);
            Log.e(TAG, "Failed to connect GATT to " + address, e);
        }
    }

    @PluginMethod
    public void sendMessage(PluginCall call) {
        String deviceId = call.getString("deviceId");
        String message = call.getString("message");

        if (deviceId == null || message == null) {
            call.reject("Missing deviceId or message");
            return;
        }

        byte[] payload = message.getBytes(StandardCharsets.UTF_8);
        if (payload.length > MeshFrames.MAX_MESSAGE_BYTES) {
            call.reject("Message too large for Bluetooth mesh (" + payload.length + " bytes, max " + MeshFrames.MAX_MESSAGE_BYTES + ")");
            return;
        }

        // CLIENT path: we initiated the connection and write to the peer's characteristic.
        DeviceLink link = clientLinks.get(deviceId);
        if (link == null || !connectedDevices.containsKey(deviceId)) {
            // SERVER path: the remote device connected to US and subscribed to notifications.
            link = serverConnectedDevices.containsKey(deviceId) ? serverLinks.get(deviceId) : null;
        }
        if (link == null) {
            call.reject("Device not connected");
            return;
        }

        List<byte[]> frames;
        try {
            frames = MeshFrames.encode(payload, link.maxFrameSize());
        } catch (IllegalArgumentException e) {
            call.reject("Cannot frame message: " + e.getMessage());
            return;
        }
        // The call resolves once every frame has been handed to the BLE stack (or fails).
        link.enqueue(new OutgoingMessage(frames, call));
        Log.d(TAG, "Queued " + payload.length + " bytes as " + frames.size() + " frame(s) to " + deviceId);
    }

    @PluginMethod
    public void getDiscoveredDevices(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("devices", discoveredDevices.size());
        call.resolve(ret);
    }

    private void startGattServer() {
        if (bluetoothManager == null) {
            Log.e(TAG, "bluetoothManager is null, cannot start GATT server");
            return;
        }
        if (gattServer != null) return;
        gattServer = bluetoothManager.openGattServer(getContext(), gattServerCallback);
        if (gattServer == null) {
            Log.e(TAG, "openGattServer returned null");
            return;
        }

        BluetoothGattService service = new BluetoothGattService(
            SERVICE_UUID,
            BluetoothGattService.SERVICE_TYPE_PRIMARY
        );

        BluetoothGattCharacteristic characteristic = new BluetoothGattCharacteristic(
            CHARACTERISTIC_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE |
            BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        );
        // CCCD so clients can subscribe to notifications (server -> client messages).
        BluetoothGattDescriptor cccd = new BluetoothGattDescriptor(
            CCCD_UUID,
            BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE
        );
        characteristic.addDescriptor(cccd);

        service.addCharacteristic(characteristic);
        gattServer.addService(service);
    }

    // ---------------------------------------------------------------------------------------
    // Outgoing frame queue. Android allows only one outstanding GATT operation per connection,
    // so each device has a FIFO of frames; the next frame is sent from the completion callback
    // (onCharacteristicWrite for client writes, onNotificationSent for server notifications).
    // ---------------------------------------------------------------------------------------

    private static final class OutgoingMessage {
        final List<byte[]> frames;
        final PluginCall call;
        int next = 0;

        OutgoingMessage(List<byte[]> frames, PluginCall call) {
            this.frames = frames;
            this.call = call;
        }
    }

    private final class DeviceLink {
        final String address;
        final boolean isClient;           // true: we write to the peer; false: we notify the peer
        final BluetoothGatt gatt;         // client only
        final BluetoothDevice device;     // server only
        volatile int mtu = DEFAULT_MTU;
        volatile boolean ready;           // client: notifications enabled; server: peer subscribed
        private final java.util.ArrayDeque<OutgoingMessage> queue = new java.util.ArrayDeque<>();
        private boolean inFlight = false;

        DeviceLink(String address, BluetoothGatt gatt) {
            this.address = address; this.isClient = true; this.gatt = gatt; this.device = null;
        }

        DeviceLink(String address, BluetoothDevice device) {
            this.address = address; this.isClient = false; this.gatt = null; this.device = device;
        }

        int maxFrameSize() {
            // ATT payload = MTU - 3 bytes of ATT header. Notifications and writes share this limit.
            return Math.max(MeshFrames.HEADER_SIZE + MeshFrames.MIN_CHUNK_BYTES, mtu - 3);
        }

        void enqueue(OutgoingMessage msg) {
            synchronized (this) {
                queue.add(msg);
            }
            pump();
        }

        void markReady() {
            ready = true;
            pump();
        }

        /** Called from the GATT completion callback for the frame in flight. */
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
                if (writeFrame(frame)) return; // completion callback continues the pump
                // Immediate failure: fail this message and try the next one.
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
                pending = new java.util.ArrayList<>(queue);
                queue.clear();
                inFlight = false;
                ready = false;
            }
            for (OutgoingMessage m : pending) {
                try { m.call.reject(reason); } catch (Exception ignored) {}
            }
        }

        private void resolve(OutgoingMessage m, boolean success) {
            try {
                if (!success) {
                    // Reject so the JS side (which only catches errors) knows the send failed.
                    m.call.reject("BLE write failed to " + address);
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("success", success);
                ret.put("frames", m.frames.size());
                m.call.resolve(ret);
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

    /** Feeds one received frame; emits messageReceived when a message is complete. */
    private void handleIncomingFrame(String deviceId, byte[] frame) {
        if (frame == null) return;
        byte[] complete = reassembler.accept(deviceId, frame, System.currentTimeMillis());
        if (complete == null) return;

        String message = new String(complete, StandardCharsets.UTF_8);
        Log.d(TAG, "Received " + complete.length + " bytes from " + deviceId);

        JSObject ret = new JSObject();
        ret.put("deviceId", deviceId);
        ret.put("message", message);
        notifyListeners("messageReceived", ret);
    }

    @SuppressWarnings("deprecation")
    private void enableNotifications(BluetoothGatt gatt) {
        String deviceId = gatt.getDevice().getAddress();
        DeviceLink link = clientLinks.get(deviceId);
        try {
            BluetoothGattService service = gatt.getService(SERVICE_UUID);
            BluetoothGattCharacteristic ch = service != null ? service.getCharacteristic(CHARACTERISTIC_UUID) : null;
            if (ch == null) {
                Log.w(TAG, "XitChat service not found on " + deviceId + " (not a XitChat node)");
                return;
            }
            gatt.setCharacteristicNotification(ch, true);
            BluetoothGattDescriptor cccd = ch.getDescriptor(CCCD_UUID);
            if (cccd == null) {
                // Peer without CCCD: we can still write to it; mark ready.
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
        notifyListeners("deviceReady", ret);
    }

    private boolean checkPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
                   ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED &&
                   ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        } else {
            return ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED &&
                   ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.BLUETOOTH_ADMIN) == PackageManager.PERMISSION_GRANTED &&
                   ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        }
    }

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            Log.d(TAG, "BLE Advertising started successfully");
            notifyListeners("advertisingStarted", new JSObject());
        }

        @Override
        public void onStartFailure(int errorCode) {
            Log.e(TAG, "BLE Advertising failed: " + errorCode);
            JSObject ret = new JSObject();
            ret.put("errorCode", errorCode);
            notifyListeners("advertisingFailed", ret);
        }
    };

    private final ScanCallback scanCallback = new ScanCallback() {
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            BluetoothDevice device = result.getDevice();
            
            if (!discoveredDevices.contains(device)) {
                discoveredDevices.add(device);
                
                String deviceName = "Unknown";
                try { deviceName = device.getName() != null ? device.getName() : "Unknown"; } catch (SecurityException ignored) {}

                JSObject ret = new JSObject();
                ret.put("deviceId", device.getAddress());
                ret.put("deviceName", deviceName);
                ret.put("rssi", result.getRssi());

                notifyListeners("deviceDiscovered", ret);
                Log.d(TAG, "Discovered device: " + deviceName + " (" + device.getAddress() + ")");
                connectToDiscoveredDevice(device);
            }
        }

        @Override
        public void onScanFailed(int errorCode) {
            Log.e(TAG, "BLE Scan failed: " + errorCode);
            JSObject ret = new JSObject();
            ret.put("errorCode", errorCode);
            notifyListeners("scanFailed", ret);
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
                // Sequence (one GATT op at a time): requestMtu -> onMtuChanged -> discoverServices
                // -> onServicesDiscovered -> enable notifications -> onDescriptorWrite -> ready.
                boolean mtuRequested = false;
                try {
                    mtuRequested = gatt.requestMtu(REQUESTED_MTU);
                } catch (SecurityException ignored) {}
                if (!mtuRequested) {
                    try { gatt.discoverServices(); } catch (SecurityException ignored) {}
                }

                String deviceName = "Unknown";
                try { deviceName = gatt.getDevice().getName() != null ? gatt.getDevice().getName() : "Unknown"; } catch (SecurityException ignored) {}

                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("deviceName", deviceName);
                ret.put("connected", true);
                notifyListeners("deviceConnected", ret);
                Log.d(TAG, "Client GATT connected: " + deviceId);
            } else if (newState == BluetoothGatt.STATE_DISCONNECTED) {
                connectedDevices.remove(deviceId);
                DeviceLink link = clientLinks.remove(deviceId);
                if (link != null) link.failAll("Device disconnected");
                reassembler.clearSender(deviceId);
                try {
                    gatt.close();
                } catch (Exception ignored) {}

                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("connected", false);
                notifyListeners("deviceDisconnected", ret);
                Log.d(TAG, "Client GATT disconnected: " + deviceId);
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            String deviceId = gatt.getDevice().getAddress();
            DeviceLink link = clientLinks.get(deviceId);
            if (link != null && status == BluetoothGatt.GATT_SUCCESS) link.mtu = mtu;
            Log.d(TAG, "MTU for " + deviceId + " = " + mtu + " (status " + status + ")");
            try { gatt.discoverServices(); } catch (SecurityException ignored) {}
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt gatt, int status) {
            if (gatt == null || gatt.getDevice() == null) return;
            String deviceId = gatt.getDevice().getAddress();
            if (status == BluetoothGatt.GATT_SUCCESS) {
                Log.d(TAG, "Services discovered for " + deviceId);
                enableNotifications(gatt);
            } else {
                Log.w(TAG, "Service discovery failed for " + deviceId + " status=" + status);
            }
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

        // API < 33 only (on 33+ the overload above is called instead).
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
                Log.d(TAG, "Device connected: " + deviceId);
                // Track so sendMessage can use notifications for this peer once it subscribes.
                serverConnectedDevices.put(deviceId, device);
                serverLinks.put(deviceId, new DeviceLink(deviceId, device));

                String devName = "Unknown";
                try { devName = device.getName() != null ? device.getName() : "Unknown"; } catch (SecurityException ignored) {}

                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("deviceName", devName);
                ret.put("connected", true);
                notifyListeners("deviceConnected", ret);
            } else if (newState == BluetoothGatt.STATE_DISCONNECTED) {
                Log.d(TAG, "Device disconnected: " + deviceId);
                serverConnectedDevices.remove(deviceId);
                DeviceLink link = serverLinks.remove(deviceId);
                if (link != null) link.failAll("Device disconnected");
                preparedWrites.remove(deviceId);
                reassembler.clearSender(deviceId);

                JSObject ret = new JSObject();
                ret.put("deviceId", deviceId);
                ret.put("connected", false);
                notifyListeners("deviceDisconnected", ret);
            }
        }

        @Override
        public void onMtuChanged(BluetoothDevice device, int mtu) {
            DeviceLink link = serverLinks.get(device.getAddress());
            if (link != null) link.mtu = mtu;
            Log.d(TAG, "Server-side MTU for " + device.getAddress() + " = " + mtu);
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
                    // Long write: buffer until onExecuteWrite. Our frames fit the MTU, but peers may still do this.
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
            if (execute && buf != null) {
                handleIncomingFrame(device.getAddress(), buf.toByteArray());
            }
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
