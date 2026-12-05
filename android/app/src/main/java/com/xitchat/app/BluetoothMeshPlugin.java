package com.xitchat.app;

import android.Manifest;
import android.os.Build;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.nio.charset.StandardCharsets;

/**
 * Thin JS bridge over {@link BleMeshEngine}. The engine (advertiser, scanner, GATT server, links)
 * lives for the whole process so the foreground service can keep the mesh up with the screen off;
 * this plugin only translates calls and forwards events. Method names, event names and payloads are
 * unchanged from the previous plugin, so the JS side needs no changes.
 */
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

    private BleMeshEngine engine;

    /** Forwards engine events to JS. Received messages are retained until a JS listener consumes them. */
    private final MeshEvents.Sink sink = (event, data) ->
        notifyListeners(event, data, "messageReceived".equals(event));

    @Override
    public void load() {
        try {
            engine = BleMeshEngine.get(getContext());
            MeshEvents.attach(MeshEvents.BLE, sink);
        } catch (Exception e) {
            Log.e(TAG, "Error loading BluetoothMeshPlugin", e);
        }
    }

    @Override
    protected void handleOnDestroy() {
        // The engine keeps running (the foreground service may own it); only stop forwarding.
        MeshEvents.detach(MeshEvents.BLE, sink);
    }

    private BleMeshEngine engine() {
        if (engine == null) engine = BleMeshEngine.get(getContext());
        return engine;
    }

    @PluginMethod
    public void initialize(PluginCall call) {
        if (engine().hasPermissions()) {
            checkHardwareAndResolve(call);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            requestPermissionForAliases(new String[]{"bluetoothScan", "bluetoothConnect", "bluetoothAdvertise"},
                call, "checkHardwareCallback");
        } else {
            requestPermissionForAliases(new String[]{"bluetooth", "bluetoothAdmin", "location"},
                call, "checkHardwareLegacyCallback");
        }
    }

    @PermissionCallback
    private void checkHardwareCallback(PluginCall call) {
        if (getPermissionState("bluetoothScan") == PermissionState.GRANTED
            && getPermissionState("bluetoothConnect") == PermissionState.GRANTED
            && getPermissionState("bluetoothAdvertise") == PermissionState.GRANTED) {
            checkHardwareAndResolve(call);
        } else {
            call.reject("Bluetooth permissions are required for Mesh networking");
        }
    }

    @PermissionCallback
    private void checkHardwareLegacyCallback(PluginCall call) {
        if (getPermissionState("bluetooth") == PermissionState.GRANTED
            && getPermissionState("bluetoothAdmin") == PermissionState.GRANTED
            && getPermissionState("location") == PermissionState.GRANTED) {
            checkHardwareAndResolve(call);
        } else {
            call.reject("Bluetooth permissions are required for Mesh networking");
        }
    }

    private void checkHardwareAndResolve(PluginCall call) {
        BleMeshEngine e = engine();
        if (!e.hasAdapter()) {
            call.reject("Bluetooth not supported on this device");
            return;
        }
        if (!e.isEnabled()) {
            call.reject("Bluetooth is not enabled. Please turn on Bluetooth in device settings.");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("message", "Bluetooth mesh initialized and permissions granted");
        ret.put("bluetoothEnabled", true);
        ret.put("hasScanner", e.hasScanner());
        ret.put("hasAdvertiser", e.hasAdvertiser());
        call.resolve(ret);
    }

    @PluginMethod
    public void startAdvertising(PluginCall call) {
        String error = engine().startAdvertising();
        if (error != null) {
            call.reject(error);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("advertising", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopAdvertising(PluginCall call) {
        engine().stopAdvertising();
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("advertising", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void startScanning(PluginCall call) {
        String error = engine().startScanning();
        if (error != null) {
            call.reject(error);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("scanning", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopScanning(PluginCall call) {
        engine().stopScanning();
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("scanning", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void sendMessage(PluginCall call) {
        String deviceId = call.getString("deviceId");
        String message = call.getString("message");
        if (deviceId == null || message == null) {
            call.reject("Missing deviceId or message");
            return;
        }
        engine().send(deviceId, message.getBytes(StandardCharsets.UTF_8), (success, frames, error) -> {
            if (!success) {
                // Reject so the JS side (which only catches errors) knows the send failed.
                call.reject(error != null ? error : "BLE write failed");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("frames", frames);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getDiscoveredDevices(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("devices", engine().discoveredCount());
        call.resolve(ret);
    }
}
