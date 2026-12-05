package com.xitchat.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Register custom plugins BEFORE super.onCreate so they are available to the bridge
        try {
            registerPlugin(BluetoothMeshPlugin.class);
        } catch (Exception e) {
            android.util.Log.e("XitChat", "Failed to register BluetoothMeshPlugin", e);
        }
        try {
            registerPlugin(WiFiDirectPlugin.class);
        } catch (Exception e) {
            android.util.Log.e("XitChat", "Failed to register WiFiDirectPlugin", e);
        }
        try {
            registerPlugin(MeshServicePlugin.class);
        } catch (Exception e) {
            android.util.Log.e("XitChat", "Failed to register MeshServicePlugin", e);
        }
        try {
            registerPlugin(GemmaPlugin.class);
        } catch (Exception e) {
            android.util.Log.e("XitChat", "Failed to register GemmaPlugin", e);
        }

        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        // Visible: continuous BLE scanning, and deliver messages buffered while in the background.
        MeshEvents.setAppVisible(true);
    }

    @Override
    public void onPause() {
        // Not visible: the WebView may be suspended, so received messages are buffered natively and
        // BLE scanning switches to the duty cycle (only if the foreground service keeps us alive).
        MeshEvents.setAppVisible(false);
        super.onPause();
    }
}
