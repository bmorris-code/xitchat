package com.xitchat.app;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.wifi.p2p.WifiP2pConfig;
import android.net.wifi.p2p.WifiP2pDevice;
import android.net.wifi.p2p.WifiP2pManager;
import android.os.Build;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Wi-Fi Direct mesh engine. Process-lifetime singleton (application context) so the socket server and
 * open peer connections survive the WebView being suspended or the Activity being destroyed while the
 * foreground service runs. WiFiDirectPlugin is a thin JS bridge over it.
 */
public final class WifiMeshEngine {
    private static final String TAG = "WifiMeshEngine";
    static final int SERVER_PORT = 8888;

    // Framing: every message is a 4-byte big-endian length followed by that many UTF-8 bytes.
    static final int MAX_FRAME_BYTES = 1024 * 1024;
    static final int MAX_CONNECTIONS = 8;
    static final int IDLE_TIMEOUT_MS = 5 * 60 * 1000;
    static final int CONNECT_TIMEOUT_MS = 5000;

    public interface ResultCallback {
        void onSuccess(JSObject result);
        void onError(String message);
    }

    private static volatile WifiMeshEngine instance;

    public static WifiMeshEngine get(Context context) {
        WifiMeshEngine local = instance;
        if (local == null) {
            synchronized (WifiMeshEngine.class) {
                local = instance;
                if (local == null) {
                    local = new WifiMeshEngine(context.getApplicationContext());
                    instance = local;
                }
            }
        }
        return local;
    }

    private final Context appContext;
    private WifiP2pManager wifiP2pManager;
    private WifiP2pManager.Channel channel;
    private final BroadcastReceiver receiver = new P2pReceiver();
    private final IntentFilter intentFilter = new IntentFilter();
    private volatile boolean receiverRegistered = false;

    private final List<WifiP2pDevice> peers = new CopyOnWriteArrayList<>();
    private volatile boolean isDiscovering = false;
    private volatile ServerSocket serverSocket;
    private final Map<String, PeerConnection> connections = new ConcurrentHashMap<>();
    private final AtomicInteger connectionCount = new AtomicInteger(0);
    private volatile String currentGroupOwnerAddress;
    private volatile String lastClientAddress;
    private volatile boolean isGroupOwner = false;

    private WifiMeshEngine(Context appContext) {
        this.appContext = appContext;
        intentFilter.addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION);
        intentFilter.addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION);
        intentFilter.addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION);
        intentFilter.addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION);
        acquireManager();
    }

    private void acquireManager() {
        try {
            if (wifiP2pManager == null) {
                wifiP2pManager = (WifiP2pManager) appContext.getSystemService(Context.WIFI_P2P_SERVICE);
            }
            if (wifiP2pManager != null && channel == null) {
                channel = wifiP2pManager.initialize(appContext, appContext.getMainLooper(), null);
            }
        } catch (Exception e) {
            Log.e(TAG, "Wi-Fi Direct init failed", e);
        }
    }

    /** Returns null on success, or an error message. */
    public synchronized String initialize() {
        acquireManager();
        if (wifiP2pManager == null) return "WiFi Direct not supported on this device";
        if (!receiverRegistered) {
            try {
                // Wi-Fi P2P intents are protected system broadcasts.
                appContext.registerReceiver(receiver, intentFilter);
                receiverRegistered = true;
            } catch (Exception e) {
                Log.e(TAG, "registerReceiver failed", e);
            }
        }
        return null;
    }

    public boolean hasPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return granted(Manifest.permission.NEARBY_WIFI_DEVICES) && granted(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        return granted(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    private boolean granted(String permission) {
        return ActivityCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED;
    }

    public int connectedCount() {
        int n = 0;
        for (PeerConnection c : connections.values()) if (c.isUsable()) n++;
        return n;
    }

    public boolean isServerRunning() {
        ServerSocket s = serverSocket;
        return s != null && !s.isClosed();
    }

    /** Used by the foreground service: make sure inbound connections are accepted. */
    public void ensureRunning() {
        if (initialize() != null) return;
        startServer(null);
    }

    // ------------------------------------------------------------------ discovery / groups

    public void startDiscovery(ResultCallback cb) {
        if (!hasPermissions()) { cb.onError("Missing WiFi Direct/Location permissions"); return; }
        if (isDiscovering) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("discovering", true);
            cb.onSuccess(ret);
            return;
        }
        acquireManager();
        if (wifiP2pManager == null || channel == null) { cb.onError("WiFi Direct not initialized or not supported"); return; }
        try {
            wifiP2pManager.discoverPeers(channel, new WifiP2pManager.ActionListener() {
                @Override
                public void onSuccess() {
                    isDiscovering = true;
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    ret.put("discovering", true);
                    cb.onSuccess(ret);
                }

                @Override
                public void onFailure(int reasonCode) {
                    JSObject ret = new JSObject();
                    ret.put("success", false);
                    ret.put("discovering", false);
                    ret.put("reasonCode", reasonCode);
                    cb.onSuccess(ret);
                }
            });
        } catch (SecurityException e) {
            cb.onError("Missing WiFi Direct permission: " + e.getMessage());
        }
    }

    public void stopDiscovery(ResultCallback cb) {
        if (wifiP2pManager == null || channel == null) { cb.onError("WiFi Direct not initialized"); return; }
        wifiP2pManager.stopPeerDiscovery(channel, new WifiP2pManager.ActionListener() {
            @Override
            public void onSuccess() {
                isDiscovering = false;
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("discovering", false);
                cb.onSuccess(ret);
            }

            @Override
            public void onFailure(int reasonCode) {
                cb.onError("Stop discovery failed with code: " + reasonCode);
            }
        });
    }

    public void connectToPeer(String deviceAddress, ResultCallback cb) {
        if (deviceAddress == null) { cb.onError("Missing deviceAddress"); return; }
        acquireManager();
        if (wifiP2pManager == null || channel == null) { cb.onError("WiFi Direct not initialized"); return; }
        WifiP2pConfig config = new WifiP2pConfig();
        config.deviceAddress = deviceAddress;
        try {
            wifiP2pManager.connect(channel, config, new WifiP2pManager.ActionListener() {
                @Override
                public void onSuccess() {
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    ret.put("deviceAddress", deviceAddress);
                    cb.onSuccess(ret);
                }

                @Override
                public void onFailure(int reasonCode) {
                    cb.onError("Connection failed with code: " + reasonCode);
                }
            });
        } catch (SecurityException e) {
            cb.onError("Missing WiFi Direct permission: " + e.getMessage());
        }
    }

    public JSArray peersArray() {
        JSArray arr = new JSArray();
        for (WifiP2pDevice device : peers) {
            JSObject o = new JSObject();
            o.put("deviceName", device.deviceName);
            o.put("deviceAddress", device.deviceAddress);
            o.put("status", device.status);
            arr.put(o);
        }
        return arr;
    }

    // ------------------------------------------------------------------ sockets

    public void startServer(ResultCallback cb) {
        ServerSocket existing = serverSocket;
        if (existing != null && !existing.isClosed()) {
            if (cb != null) {
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("port", SERVER_PORT);
                cb.onSuccess(ret);
            }
            return;
        }
        Thread t = new Thread(() -> {
            ServerSocket server;
            synchronized (WifiMeshEngine.this) {
                if (serverSocket != null && !serverSocket.isClosed()) {
                    server = null;
                } else {
                    try {
                        server = new ServerSocket();
                        server.setReuseAddress(true);
                        server.bind(new InetSocketAddress(SERVER_PORT));
                        serverSocket = server;
                    } catch (IOException e) {
                        Log.e(TAG, "Server error", e);
                        if (cb != null) cb.onError("Server error: " + e.getMessage());
                        return;
                    }
                }
            }
            if (cb != null) {
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("port", SERVER_PORT);
                cb.onSuccess(ret);
            }
            if (server == null) return; // another thread already runs the accept loop
            while (!server.isClosed()) {
                try {
                    Socket client = server.accept();
                    handleClient(client);
                } catch (IOException e) {
                    if (!server.isClosed()) Log.w(TAG, "Accept failed: " + e.getMessage());
                }
            }
        }, "WiFiDirect-server");
        t.setDaemon(true);
        t.start();
    }

    public void stopAll() {
        ServerSocket s = serverSocket;
        serverSocket = null;
        if (s != null) {
            try { s.close(); } catch (IOException ignored) {}
        }
        for (PeerConnection conn : connections.values()) conn.close();
        connections.clear();
        if (receiverRegistered) {
            try { appContext.unregisterReceiver(receiver); } catch (Exception ignored) {}
            receiverRegistered = false;
        }
        MeshEvents.notifyStatusChanged();
    }

    /** Sends on a background thread; the callback fires once the frame is written (or fails). */
    public void send(String targetAddress, byte[] body, ResultCallback cb) {
        if (body == null) { cb.onError("Missing message"); return; }
        if (body.length > MAX_FRAME_BYTES) {
            cb.onError("Message too large (" + body.length + " bytes, max " + MAX_FRAME_BYTES + ")");
            return;
        }
        new Thread(() -> {
            String resolvedTarget = targetAddress;
            if (resolvedTarget == null || !isLikelyIpAddress(resolvedTarget)) {
                if (isGroupOwner && lastClientAddress != null) resolvedTarget = lastClientAddress;
                else if (currentGroupOwnerAddress != null) resolvedTarget = currentGroupOwnerAddress;
            }
            if (resolvedTarget == null || !isLikelyIpAddress(resolvedTarget)) {
                cb.onError("No connected peer IP available");
                return;
            }
            // Resolves only after the frame is written on a live, non-retired socket. A retired socket
            // (glare tie-break) means re-send on the surviving one; a dead socket gets one retry.
            int failures = 0;
            IOException lastError = null;
            for (int attempt = 0; attempt < 4 && failures < 2; attempt++) {
                PeerConnection conn = null;
                try {
                    conn = getOrOpenConnection(resolvedTarget);
                    conn.send(body);
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    cb.onSuccess(ret);
                    return;
                } catch (ConnectionRetiredException e) {
                    lastError = e;
                } catch (IOException e) {
                    lastError = e;
                    failures++;
                    if (conn != null) conn.close();
                }
            }
            cb.onError("Failed to send message: " + (lastError != null ? lastError.getMessage() : "unknown error"));
        }, "WiFiDirect-send").start();
    }

    private PeerConnection getOrOpenConnection(String address) throws IOException {
        PeerConnection existing = connections.get(address);
        if (existing != null && existing.isUsable()) return existing;
        if (connectionCount.get() >= MAX_CONNECTIONS) throw new IOException("Too many open connections");
        Socket socket = new Socket();
        socket.connect(new InetSocketAddress(address, SERVER_PORT), CONNECT_TIMEOUT_MS);
        PeerConnection conn = registerConnection(address, socket, true);
        if (conn == null) throw new IOException("Too many open connections");
        return conn;
    }

    /**
     * Registers a socket, starts its reader, and returns the connection that should carry sends.
     * Glare: both phones keep the socket opened by the lower-addressed phone; the other is retired
     * gracefully (flushed + half-closed) so nothing already written is lost.
     */
    private PeerConnection registerConnection(String address, Socket socket, boolean outbound) {
        if (connectionCount.incrementAndGet() > MAX_CONNECTIONS) {
            connectionCount.decrementAndGet();
            try { socket.close(); } catch (IOException ignored) {}
            return null;
        }
        PeerConnection conn;
        try {
            conn = new PeerConnection(address, socket, outbound);
        } catch (IOException e) {
            connectionCount.decrementAndGet();
            try { socket.close(); } catch (IOException ignored) {}
            return null;
        }
        PeerConnection keep;
        PeerConnection retire = null;
        synchronized (connections) {
            PeerConnection existing = connections.get(address);
            if (existing != null && existing.isUsable() && existing.outbound != conn.outbound
                    && !conn.preferredOver(existing)) {
                keep = existing;
                retire = conn;
            } else {
                connections.put(address, conn);
                keep = conn;
                if (existing != null && existing != conn) retire = existing;
            }
        }
        conn.startReader();
        if (retire != null) retire.retire();
        MeshEvents.notifyStatusChanged();
        return keep;
    }

    private static final class ConnectionRetiredException extends IOException {
        ConnectionRetiredException(String address) { super("Connection to " + address + " was retired"); }
    }

    static long ipv4ToLong(String ip) {
        if (ip == null) return -1;
        String[] parts = ip.split("\\.");
        if (parts.length != 4) return -1;
        long v = 0;
        try {
            for (String part : parts) {
                int octet = Integer.parseInt(part);
                if (octet < 0 || octet > 255) return -1;
                v = (v << 8) | octet;
            }
        } catch (NumberFormatException e) {
            return -1;
        }
        return v;
    }

    static int compareAddresses(String a, String b) {
        long la = ipv4ToLong(a), lb = ipv4ToLong(b);
        if (la >= 0 && lb >= 0) return Long.compare(la, lb);
        return String.valueOf(a).compareTo(String.valueOf(b));
    }

    /** Framed bidirectional connection: [4-byte BE length N][N bytes UTF-8], repeated. No auth here. */
    private final class PeerConnection {
        final String address;
        final Socket socket;
        final DataInputStream in;
        final DataOutputStream out;
        final boolean outbound;
        final String initiatorAddress;
        final String responderAddress;
        private volatile boolean closed = false;
        private volatile boolean retired = false;

        PeerConnection(String address, Socket socket, boolean outbound) throws IOException {
            this.address = address;
            this.socket = socket;
            this.outbound = outbound;
            String local = socket.getLocalAddress() != null ? socket.getLocalAddress().getHostAddress() : "";
            this.initiatorAddress = outbound ? local : address;
            this.responderAddress = outbound ? address : local;
            socket.setSoTimeout(IDLE_TIMEOUT_MS);
            socket.setTcpNoDelay(true);
            socket.setKeepAlive(true);
            this.in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
            this.out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));
        }

        boolean isOpen() { return !closed && socket.isConnected() && !socket.isClosed(); }

        boolean isUsable() { return isOpen() && !retired; }

        boolean preferredOver(PeerConnection other) {
            return compareAddresses(initiatorAddress, responderAddress) < 0
                && compareAddresses(other.initiatorAddress, other.responderAddress) > 0;
        }

        void send(byte[] body) throws IOException {
            synchronized (out) {
                if (retired) throw new ConnectionRetiredException(address);
                if (closed) throw new IOException("Connection to " + address + " is closed");
                out.writeInt(body.length);
                out.write(body);
                out.flush();
            }
        }

        void retire() {
            synchronized (out) {
                if (retired || closed) return;
                retired = true;
                try {
                    out.flush();
                    socket.shutdownOutput();
                    socket.setSoTimeout(30_000);
                } catch (IOException e) {
                    Log.d(TAG, "Retire of " + address + " failed: " + e.getMessage());
                }
            }
        }

        void startReader() {
            Thread t = new Thread(this::readLoop, "WiFiDirect-reader-" + address);
            t.setDaemon(true);
            t.start();
        }

        private void readLoop() {
            try {
                while (isOpen()) {
                    int length = in.readInt();
                    if (length < 0 || length > MAX_FRAME_BYTES) {
                        Log.w(TAG, "Invalid frame length " + length + " from " + address + "; closing");
                        break;
                    }
                    byte[] body = new byte[length];
                    in.readFully(body);
                    JSObject ret = new JSObject();
                    ret.put("message", new String(body, StandardCharsets.UTF_8));
                    ret.put("from", address);
                    MeshEvents.emitMessage(MeshEvents.WIFI, ret, length);
                }
            } catch (SocketTimeoutException e) {
                Log.d(TAG, "Idle timeout, closing connection to " + address);
            } catch (EOFException e) {
                Log.d(TAG, "Peer closed connection: " + address);
            } catch (IOException e) {
                if (!closed) Log.w(TAG, "Connection error with " + address + ": " + e.getMessage());
            } finally {
                close();
            }
        }

        synchronized void close() {
            if (closed) return;
            closed = true;
            connections.remove(address, this);
            connectionCount.decrementAndGet();
            try { socket.close(); } catch (IOException ignored) {}
            MeshEvents.notifyStatusChanged();
        }
    }

    private static boolean isLikelyIpAddress(String value) {
        return value != null && value.matches("\\d{1,3}(\\.\\d{1,3}){3}");
    }

    private void handleClient(Socket client) {
        String address = client.getInetAddress() != null ? client.getInetAddress().getHostAddress() : null;
        if (address == null) {
            try { client.close(); } catch (IOException ignored) {}
            return;
        }
        lastClientAddress = address;
        registerConnection(address, client, false);
    }

    private final class P2pReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            if (WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION.equals(action)) {
                int state = intent.getIntExtra(WifiP2pManager.EXTRA_WIFI_STATE, -1);
                JSObject ret = new JSObject();
                ret.put("enabled", state == WifiP2pManager.WIFI_P2P_STATE_ENABLED);
                MeshEvents.emit(MeshEvents.WIFI, "stateChanged", ret);
            } else if (WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION.equals(action)) {
                if (wifiP2pManager == null || channel == null) return;
                try {
                    wifiP2pManager.requestPeers(channel, peerList -> {
                        peers.clear();
                        peers.addAll(peerList.getDeviceList());
                        JSObject ret = new JSObject();
                        ret.put("peers", peersArray());
                        MeshEvents.emit(MeshEvents.WIFI, "peersChanged", ret);
                    });
                } catch (SecurityException e) {
                    Log.w(TAG, "requestPeers permission missing");
                }
            } else if (WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION.equals(action)) {
                if (wifiP2pManager == null || channel == null) return;
                wifiP2pManager.requestConnectionInfo(channel, info -> {
                    JSObject ret = new JSObject();
                    if (info != null && info.groupFormed) {
                        isGroupOwner = info.isGroupOwner;
                        currentGroupOwnerAddress = info.groupOwnerAddress != null
                            ? info.groupOwnerAddress.getHostAddress() : null;
                        ret.put("connected", true);
                        ret.put("isGroupOwner", info.isGroupOwner);
                        ret.put("groupOwnerAddress", currentGroupOwnerAddress);
                    } else {
                        ret.put("connected", false);
                    }
                    MeshEvents.emit(MeshEvents.WIFI, "connectionChanged", ret);
                    MeshEvents.notifyStatusChanged();
                });
            }
        }
    }
}
