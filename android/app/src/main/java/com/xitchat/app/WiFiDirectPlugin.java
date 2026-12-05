package com.xitchat.app;

import android.Manifest;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

import java.nio.charset.StandardCharsets;

/**
 * Thin JS bridge over {@link WifiMeshEngine}. The socket server and peer connections live for the
 * whole process so they survive the WebView being suspended while the foreground service runs.
 * Method names, event names and payloads are unchanged.
 */
@CapacitorPlugin(
    name = "WiFiDirect",
    permissions = {
        @Permission(strings = {Manifest.permission.ACCESS_WIFI_STATE}, alias = "wifiState"),
        @Permission(strings = {Manifest.permission.CHANGE_WIFI_STATE}, alias = "changeWifiState"),
        @Permission(strings = {Manifest.permission.ACCESS_FINE_LOCATION}, alias = "location"),
        @Permission(strings = {Manifest.permission.NEARBY_WIFI_DEVICES}, alias = "nearbyWifiDevices")
    }
)
public class WiFiDirectPlugin extends Plugin {
    private static final String TAG = "WiFiDirectPlugin";

    private WifiMeshEngine engine;

    private final MeshEvents.Sink sink = (event, data) ->
        notifyListeners(event, data, "messageReceived".equals(event));

    @Override
    public void load() {
        try {
            engine = WifiMeshEngine.get(getContext());
            MeshEvents.attach(MeshEvents.WIFI, sink);
        } catch (Exception e) {
            Log.e(TAG, "Error loading WiFiDirectPlugin", e);
        }
    }

    @Override
    protected void handleOnDestroy() {
        // Sockets stay up for the foreground service; if it isn't running the process goes soon anyway.
        MeshEvents.detach(MeshEvents.WIFI, sink);
    }

    private WifiMeshEngine engine() {
        if (engine == null) engine = WifiMeshEngine.get(getContext());
        return engine;
    }

    private WifiMeshEngine.ResultCallback forward(PluginCall call) {
        return new WifiMeshEngine.ResultCallback() {
            @Override
            public void onSuccess(JSObject result) { call.resolve(result); }

            @Override
            public void onError(String message) { call.reject(message); }
        };
    }

    @PluginMethod
    public void initialize(PluginCall call) {
        String error = engine().initialize();
        if (error != null) {
            call.reject(error);
            return;
        }
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("message", "WiFi Direct initialized");
        call.resolve(ret);
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        engine().startDiscovery(forward(call));
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) {
        engine().stopDiscovery(forward(call));
    }

    @PluginMethod
    public void connectToPeer(PluginCall call) {
        engine().connectToPeer(call.getString("deviceAddress"), forward(call));
    }

    @PluginMethod
    public void sendMessage(PluginCall call) {
        String message = call.getString("message");
        if (message == null) {
            call.reject("Missing message");
            return;
        }
        engine().send(call.getString("targetAddress"), message.getBytes(StandardCharsets.UTF_8), forward(call));
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        engine().startServer(forward(call));
    }

    @PluginMethod
    public void getPeers(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("peers", engine().peersArray());
        call.resolve(ret);
    }
}
