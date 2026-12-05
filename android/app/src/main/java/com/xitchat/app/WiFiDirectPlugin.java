package com.xitchat.app;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.wifi.p2p.WifiP2pConfig;
import android.net.wifi.p2p.WifiP2pDevice;
import android.net.wifi.p2p.WifiP2pDeviceList;
import android.net.wifi.p2p.WifiP2pInfo;
import android.net.wifi.p2p.WifiP2pManager;
import android.os.Build;
import android.util.Log;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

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
    private static final int SERVER_PORT = 8888;

    // Framing: every message is a 4-byte big-endian length followed by that many UTF-8 bytes.
    private static final int MAX_FRAME_BYTES = 1024 * 1024;      // 1 MB
    private static final int MAX_CONNECTIONS = 8;                 // concurrent sockets (in + out)
    private static final int IDLE_TIMEOUT_MS = 5 * 60 * 1000;     // close sockets idle for 5 min
    private static final int CONNECT_TIMEOUT_MS = 5000;
    
    private WifiP2pManager wifiP2pManager;
    private WifiP2pManager.Channel channel;
    private BroadcastReceiver receiver;
    private IntentFilter intentFilter;
    
    private final List<WifiP2pDevice> peers = new CopyOnWriteArrayList<>();
    private volatile boolean isDiscovering = false;
    private volatile ServerSocket serverSocket;
    // One live socket per remote IP, whichever side opened it. Both directions use the same framing,
    // and every socket has a reader thread, so a reply can come back over the connection that was opened.
    private final Map<String, PeerConnection> connections = new ConcurrentHashMap<>();
    private final AtomicInteger connectionCount = new AtomicInteger(0);
    private volatile String currentGroupOwnerAddress;
    private volatile String lastClientAddress;
    private volatile boolean isGroupOwner = false;

    @Override
    public void load() {
        try {
            wifiP2pManager = (WifiP2pManager) getContext().getSystemService(Context.WIFI_P2P_SERVICE);
            if (wifiP2pManager != null) {
                channel = wifiP2pManager.initialize(getContext(), getContext().getMainLooper(), null);
            }
            
            intentFilter = new IntentFilter();
            intentFilter.addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION);
            intentFilter.addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION);
            intentFilter.addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION);
            intentFilter.addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION);
            
            receiver = new WiFiDirectBroadcastReceiver();
            
            Log.d(TAG, "WiFiDirectPlugin loaded successfully");
        } catch (Exception e) {
            Log.e(TAG, "Error loading WiFiDirectPlugin", e);
            // Don't crash the app, just log the error
        }
    }

    private boolean isReceiverRegistered = false;

    @PluginMethod
    public void initialize(PluginCall call) {
        Log.d(TAG, "initialize() called");
        try {
            if (wifiP2pManager == null) {
                // Try to re-initialize
                wifiP2pManager = (WifiP2pManager) getContext().getSystemService(Context.WIFI_P2P_SERVICE);
                if (wifiP2pManager != null) {
                    channel = wifiP2pManager.initialize(getContext(), getContext().getMainLooper(), null);
                }
            }
            
            if (wifiP2pManager == null) {
                call.reject("WiFi Direct not supported on this device");
                return;
            }
            
            if (!isReceiverRegistered && receiver != null) {
                getContext().registerReceiver(receiver, intentFilter);
                isReceiverRegistered = true;
                Log.d(TAG, "BroadcastReceiver registered");
            }
            
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("message", "WiFi Direct initialized");
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "Error initializing WiFiDirectPlugin", e);
            call.reject("Failed to initialize: " + e.getMessage());
        }
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        if (!checkPermissions()) {
            call.reject("Missing WiFi Direct/Location permissions");
            return;
        }

        if (isDiscovering) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("discovering", true);
            call.resolve(ret);
            return;
        }

        // Re-check hardware if null
        if (wifiP2pManager == null || channel == null) {
            try {
                wifiP2pManager = (WifiP2pManager) getContext().getSystemService(Context.WIFI_P2P_SERVICE);
                if (wifiP2pManager != null) {
                    channel = wifiP2pManager.initialize(getContext(), getContext().getMainLooper(), null);
                }
            } catch (Exception e) {
                Log.e(TAG, "Failed to re-initialize WiFi Direct", e);
            }
        }
        
        if (wifiP2pManager == null || channel == null) {
            call.reject("WiFi Direct not initialized or not supported");
            return;
        }
        
        wifiP2pManager.discoverPeers(channel, new WifiP2pManager.ActionListener() {
            @Override
            public void onSuccess() {
                isDiscovering = true;
                Log.d(TAG, "Peer discovery started");
                
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("discovering", true);
                call.resolve(ret);
            }

            @Override
            public void onFailure(int reasonCode) {
                Log.e(TAG, "Peer discovery failed: " + reasonCode);
                JSObject ret = new JSObject();
                ret.put("success", false);
                ret.put("discovering", false);
                ret.put("reasonCode", reasonCode);
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) {
        if (wifiP2pManager == null || channel == null) {
            call.reject("WiFi Direct not initialized");
            return;
        }
        
        wifiP2pManager.stopPeerDiscovery(channel, new WifiP2pManager.ActionListener() {
            @Override
            public void onSuccess() {
                isDiscovering = false;
                Log.d(TAG, "Peer discovery stopped");
                
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("discovering", false);
                call.resolve(ret);
            }

            @Override
            public void onFailure(int reasonCode) {
                Log.e(TAG, "Stop discovery failed: " + reasonCode);
                call.reject("Stop discovery failed with code: " + reasonCode);
            }
        });
    }

    @PluginMethod
    public void connectToPeer(PluginCall call) {
        String deviceAddress = call.getString("deviceAddress");
        
        if (deviceAddress == null) {
            call.reject("Missing deviceAddress");
            return;
        }
        
        WifiP2pConfig config = new WifiP2pConfig();
        config.deviceAddress = deviceAddress;
        
        wifiP2pManager.connect(channel, config, new WifiP2pManager.ActionListener() {
            @Override
            public void onSuccess() {
                Log.d(TAG, "Connection initiated to " + deviceAddress);
                
                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("deviceAddress", deviceAddress);
                call.resolve(ret);
            }

            @Override
            public void onFailure(int reasonCode) {
                Log.e(TAG, "Connection failed: " + reasonCode);
                call.reject("Connection failed with code: " + reasonCode);
            }
        });
    }

    @PluginMethod
    public void sendMessage(PluginCall call) {
        String message = call.getString("message");
        String targetAddress = call.getString("targetAddress");

        if (message == null) {
            call.reject("Missing message");
            return;
        }
        final byte[] body = message.getBytes(StandardCharsets.UTF_8);
        if (body.length > MAX_FRAME_BYTES) {
            call.reject("Message too large (" + body.length + " bytes, max " + MAX_FRAME_BYTES + ")");
            return;
        }

        new Thread(() -> {
            String resolvedTarget = targetAddress;
            if (resolvedTarget == null || !isLikelyIpAddress(resolvedTarget)) {
                if (isGroupOwner && lastClientAddress != null) {
                    resolvedTarget = lastClientAddress;
                } else if (currentGroupOwnerAddress != null) {
                    resolvedTarget = currentGroupOwnerAddress;
                }
            }

            if (resolvedTarget == null || !isLikelyIpAddress(resolvedTarget)) {
                call.reject("No connected peer IP available");
                return;
            }

            // The call resolves only after the whole frame is written and flushed on a live, non-retired
            // socket. If the socket was retired by the glare tie-break, the frame is re-sent on the
            // surviving connection (it was never written to the retired one). A dead socket gets one
            // retry on a fresh connection.
            int failures = 0;
            IOException lastError = null;
            for (int attempt = 0; attempt < 4 && failures < 2; attempt++) {
                PeerConnection conn = null;
                try {
                    conn = getOrOpenConnection(resolvedTarget);
                    conn.send(body);
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    call.resolve(ret);
                    return;
                } catch (ConnectionRetiredException e) {
                    lastError = e; // requeue on the surviving connection; never close a retired socket abruptly
                } catch (IOException e) {
                    lastError = e;
                    failures++;
                    if (conn != null) conn.close();
                }
            }
            Log.e(TAG, "Failed to send " + body.length + " bytes to " + resolvedTarget
                + (lastError != null ? ": " + lastError.getMessage() : ""));
            call.reject("Failed to send message: " + (lastError != null ? lastError.getMessage() : "unknown error"));
        }).start();
    }

    private PeerConnection getOrOpenConnection(String address) throws IOException {
        PeerConnection existing = connections.get(address);
        if (existing != null && existing.isUsable()) return existing;

        if (connectionCount.get() >= MAX_CONNECTIONS) {
            throw new IOException("Too many open connections");
        }
        Socket socket = new Socket();
        socket.connect(new InetSocketAddress(address, SERVER_PORT), CONNECT_TIMEOUT_MS);
        PeerConnection conn = registerConnection(address, socket, true);
        if (conn == null) throw new IOException("Too many open connections");
        return conn;
    }

    /**
     * Registers a socket (inbound or outbound), starts its reader, and returns the connection that
     * should carry sends to this address. Returns null if over the cap.
     *
     * Glare: if both phones connect to each other at once, there are two sockets for one peer. Both
     * sides keep the same one: the socket opened by the phone with the lower IP address. The other is
     * retired gracefully (output shut down after a flush, reader kept running until the peer's EOF),
     * so frames already written on it are still delivered and nothing is cut off by a reset.
     */
    private PeerConnection registerConnection(String address, Socket socket, boolean outbound) {
        if (connectionCount.incrementAndGet() > MAX_CONNECTIONS) {
            connectionCount.decrementAndGet();
            try { socket.close(); } catch (IOException ignored) {}
            Log.w(TAG, "Connection cap reached, refusing " + address);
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
                keep = existing;      // glare: the existing socket wins on both phones
                retire = conn;
            } else {
                connections.put(address, conn);
                keep = conn;          // new socket wins (glare tie-break, or it replaces a stale one)
                if (existing != null && existing != conn) retire = existing;
            }
        }
        conn.startReader();
        if (retire != null) {
            Log.d(TAG, "Retiring duplicate connection to " + address + " (outbound=" + retire.outbound + ")");
            retire.retire();
        }
        return keep;
    }

    /** Thrown when a send hits a connection retired by the glare tie-break; the caller re-sends elsewhere. */
    private static final class ConnectionRetiredException extends IOException {
        ConnectionRetiredException(String address) { super("Connection to " + address + " was retired"); }
    }

    /** IPv4 as an unsigned number for ordering; -1 if not dotted IPv4. */
    private static long ipv4ToLong(String ip) {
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

    /** Deterministic order both phones agree on: numeric IPv4 when possible, else string order. */
    private static int compareAddresses(String a, String b) {
        long la = ipv4ToLong(a), lb = ipv4ToLong(b);
        if (la >= 0 && lb >= 0) return Long.compare(la, lb);
        return String.valueOf(a).compareTo(String.valueOf(b));
    }

    /**
     * A framed, bidirectional connection to one peer.
     * Wire format: [4-byte big-endian length N][N bytes UTF-8 message], repeated.
     * Authentication is NOT done here: the JS layer signs every payload (Nostr-style signed events)
     * and verifies the sender, so this transport only enforces size, count and idle limits.
     */
    private final class PeerConnection {
        final String address;
        final Socket socket;
        final DataInputStream in;
        final DataOutputStream out;
        final boolean outbound;          // true if this phone opened the socket
        final String initiatorAddress;   // IP of the phone that opened it
        final String responderAddress;   // IP of the phone that accepted it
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

        boolean isOpen() {
            return !closed && socket.isConnected() && !socket.isClosed();
        }

        /** Open and not retired: may carry new sends. */
        boolean isUsable() {
            return isOpen() && !retired;
        }

        /** True if this socket wins the glare tie-break: it was opened by the lower-addressed phone. */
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

        /**
         * Stops new sends and half-closes: everything already written is flushed and followed by a FIN,
         * and the reader keeps draining until the peer's EOF, then the socket closes normally.
         */
        void retire() {
            synchronized (out) {
                if (retired || closed) return;
                retired = true;
                try {
                    out.flush();
                    socket.shutdownOutput();
                    socket.setSoTimeout(30_000); // don't linger if the peer never closes its side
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
                    notifyListeners("messageReceived", ret);
                    Log.d(TAG, "Received " + length + " bytes from " + address);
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
        }
    }

    private boolean isLikelyIpAddress(String value) {
        if (value == null) return false;
        return value.matches("\\d{1,3}(\\.\\d{1,3}){3}");
    }

    @PluginMethod
    public void startServer(PluginCall call) {
        if (serverSocket != null && !serverSocket.isClosed()) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("port", SERVER_PORT);
            call.resolve(ret);
            return;
        }

        new Thread(() -> {
            ServerSocket server;
            try {
                server = new ServerSocket(SERVER_PORT);
                server.setReuseAddress(true);
                serverSocket = server;
                Log.d(TAG, "Server started on port " + SERVER_PORT);
            } catch (IOException e) {
                Log.e(TAG, "Server error", e);
                call.reject("Server error: " + e.getMessage());
                return;
            }

            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("port", SERVER_PORT);
            call.resolve(ret);

            while (!server.isClosed()) {
                try {
                    Socket client = server.accept();
                    handleClient(client);
                } catch (IOException e) {
                    if (!server.isClosed()) Log.w(TAG, "Accept failed: " + e.getMessage());
                }
            }
        }, "WiFiDirect-server").start();
    }

    @PluginMethod
    public void getPeers(PluginCall call) {
        JSArray peersArray = new JSArray();
        
        for (WifiP2pDevice device : peers) {
            JSObject peerObj = new JSObject();
            peerObj.put("deviceName", device.deviceName);
            peerObj.put("deviceAddress", device.deviceAddress);
            peerObj.put("status", device.status);
            peersArray.put(peerObj);
        }
        
        JSObject ret = new JSObject();
        ret.put("peers", peersArray);
        call.resolve(ret);
    }

    private void handleClient(Socket client) {
        String address = client.getInetAddress() != null ? client.getInetAddress().getHostAddress() : null;
        if (address == null) {
            try { client.close(); } catch (IOException ignored) {}
            return;
        }
        lastClientAddress = address;
        // Reader thread is started by registerConnection; it enforces length, count and idle limits.
        registerConnection(address, client, false);
    }

    private boolean checkPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.NEARBY_WIFI_DEVICES) == PackageManager.PERMISSION_GRANTED &&
                   ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        } else {
            return ActivityCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        }
    }

    private class WiFiDirectBroadcastReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            
            if (WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION.equals(action)) {
                int state = intent.getIntExtra(WifiP2pManager.EXTRA_WIFI_STATE, -1);
                boolean enabled = state == WifiP2pManager.WIFI_P2P_STATE_ENABLED;
                
                JSObject ret = new JSObject();
                ret.put("enabled", enabled);
                notifyListeners("stateChanged", ret);
                
            } else if (WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION.equals(action)) {
                wifiP2pManager.requestPeers(channel, peerList -> {
                    peers.clear();
                    peers.addAll(peerList.getDeviceList());
                    
                    JSArray peersArray = new JSArray();
                    for (WifiP2pDevice device : peers) {
                        JSObject peerObj = new JSObject();
                        peerObj.put("deviceName", device.deviceName);
                        peerObj.put("deviceAddress", device.deviceAddress);
                        peerObj.put("status", device.status);
                        peersArray.put(peerObj);
                    }
                    
                    JSObject ret = new JSObject();
                    ret.put("peers", peersArray);
                    notifyListeners("peersChanged", ret);
                    
                    Log.d(TAG, "Peers updated: " + peers.size() + " devices found");
                });
                
            } else if (WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION.equals(action)) {
                wifiP2pManager.requestConnectionInfo(channel, info -> {
                    if (info.groupFormed) {
                        isGroupOwner = info.isGroupOwner;
                        currentGroupOwnerAddress = info.groupOwnerAddress != null ?
                                info.groupOwnerAddress.getHostAddress() : null;

                        JSObject ret = new JSObject();
                        ret.put("connected", true);
                        ret.put("isGroupOwner", info.isGroupOwner);
                        ret.put("groupOwnerAddress", currentGroupOwnerAddress);
                        notifyListeners("connectionChanged", ret);
                        
                        Log.d(TAG, "Connection established. Group owner: " + info.isGroupOwner);
                    } else {
                        JSObject ret = new JSObject();
                        ret.put("connected", false);
                        notifyListeners("connectionChanged", ret);
                    }
                });
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (receiver != null) {
            try {
                getContext().unregisterReceiver(receiver);
            } catch (Exception e) {
                Log.e(TAG, "Error unregistering receiver", e);
            }
        }
        
        if (serverSocket != null && !serverSocket.isClosed()) {
            try {
                serverSocket.close();
            } catch (IOException e) {
                Log.e(TAG, "Error closing server socket", e);
            }
        }
        
        for (PeerConnection conn : connections.values()) {
            conn.close();
        }
        connections.clear();
    }
}
