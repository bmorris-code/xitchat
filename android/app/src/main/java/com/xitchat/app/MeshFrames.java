package com.xitchat.app;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * XitChat BLE frame format (version 1).
 *
 * Every application message is split into one or more frames. Each frame is:
 *
 *   offset  size  field
 *   0       1     magic   = 0x58 ('X')
 *   1       1     version = 0x01
 *   2       4     msgId   (random, big-endian; identifies the message per sender)
 *   6       2     index   (0-based, big-endian, unsigned)
 *   8       2     count   (total frames, big-endian, unsigned, >= 1)
 *   10      n     chunk   (raw bytes of the UTF-8 message)
 *
 * Max chunk size per frame = (ATT MTU - 3) - HEADER_SIZE.
 * Receivers reassemble by (sender address, msgId) and decode the full byte array as UTF-8.
 * Pure Java, no Android dependencies, so it can be unit-tested on the JVM.
 */
public final class MeshFrames {
    public static final byte MAGIC = 0x58;
    public static final byte VERSION = 0x01;
    public static final int HEADER_SIZE = 10;
    public static final int MAX_MESSAGE_BYTES = 64 * 1024;
    public static final int MAX_FRAMES = 0xFFFF;
    public static final long PARTIAL_TIMEOUT_MS = 30_000L;
    public static final int MAX_PARTIALS_PER_SENDER = 8;

    private static final SecureRandom RANDOM = new SecureRandom();

    private MeshFrames() {}

    /** Splits a message into frames whose total size is at most {@code maxFrameSize} bytes. */
    public static List<byte[]> encode(byte[] message, int maxFrameSize) {
        if (message == null) throw new IllegalArgumentException("message is null");
        if (message.length > MAX_MESSAGE_BYTES) {
            throw new IllegalArgumentException("message too large: " + message.length + " bytes");
        }
        int chunkSize = maxFrameSize - HEADER_SIZE;
        if (chunkSize < 1) throw new IllegalArgumentException("frame size too small: " + maxFrameSize);

        int count = Math.max(1, (message.length + chunkSize - 1) / chunkSize);
        if (count > MAX_FRAMES) throw new IllegalArgumentException("too many frames: " + count);

        int msgId = RANDOM.nextInt();
        List<byte[]> frames = new ArrayList<>(count);
        for (int i = 0; i < count; i++) {
            int start = i * chunkSize;
            int len = Math.min(chunkSize, message.length - start);
            byte[] frame = new byte[HEADER_SIZE + len];
            frame[0] = MAGIC;
            frame[1] = VERSION;
            frame[2] = (byte) (msgId >>> 24);
            frame[3] = (byte) (msgId >>> 16);
            frame[4] = (byte) (msgId >>> 8);
            frame[5] = (byte) msgId;
            frame[6] = (byte) (i >>> 8);
            frame[7] = (byte) i;
            frame[8] = (byte) (count >>> 8);
            frame[9] = (byte) count;
            System.arraycopy(message, start, frame, HEADER_SIZE, len);
            frames.add(frame);
        }
        return frames;
    }

    /** Thread-safe reassembler keyed by sender address + msgId. */
    public static final class Reassembler {
        private final Map<String, Partial> partials = new ConcurrentHashMap<>();

        private static final class Partial {
            final String sender;
            final byte[][] chunks;
            final long createdAt;
            int received;
            int totalBytes;

            Partial(String sender, int count, long now) {
                this.sender = sender;
                this.chunks = new byte[count][];
                this.createdAt = now;
            }
        }

        /**
         * Feeds one frame. Returns the complete message bytes when the last missing frame arrives,
         * otherwise null. Malformed, oversized or duplicate frames are dropped (return null).
         */
        public byte[] accept(String sender, byte[] frame, long now) {
            evictExpired(now);
            if (frame == null || frame.length < HEADER_SIZE) return null;
            if (frame[0] != MAGIC || frame[1] != VERSION) return null;

            int msgId = ((frame[2] & 0xFF) << 24) | ((frame[3] & 0xFF) << 16) | ((frame[4] & 0xFF) << 8) | (frame[5] & 0xFF);
            int index = ((frame[6] & 0xFF) << 8) | (frame[7] & 0xFF);
            int count = ((frame[8] & 0xFF) << 8) | (frame[9] & 0xFF);
            if (count < 1 || index >= count) return null;

            int len = frame.length - HEADER_SIZE;
            byte[] chunk = new byte[len];
            System.arraycopy(frame, HEADER_SIZE, chunk, 0, len);

            if (count == 1) {
                return len <= MAX_MESSAGE_BYTES ? chunk : null;
            }

            String key = sender + "#" + msgId;
            Partial p = partials.get(key);
            if (p == null) {
                if (countForSender(sender) >= MAX_PARTIALS_PER_SENDER) return null;
                p = new Partial(sender, count, now);
                Partial existing = partials.putIfAbsent(key, p);
                if (existing != null) p = existing;
            }

            synchronized (p) {
                if (p.chunks.length != count) { partials.remove(key); return null; }
                if (p.chunks[index] != null) return null; // duplicate
                if (p.totalBytes + len > MAX_MESSAGE_BYTES) { partials.remove(key); return null; }
                p.chunks[index] = chunk;
                p.received++;
                p.totalBytes += len;
                if (p.received < count) return null;

                partials.remove(key);
                byte[] out = new byte[p.totalBytes];
                int pos = 0;
                for (byte[] c : p.chunks) {
                    System.arraycopy(c, 0, out, pos, c.length);
                    pos += c.length;
                }
                return out;
            }
        }

        /** Drops all partial messages from a sender (e.g. on disconnect). */
        public void clearSender(String sender) {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            while (it.hasNext()) {
                if (it.next().getValue().sender.equals(sender)) it.remove();
            }
        }

        public int size() { return partials.size(); }

        private int countForSender(String sender) {
            int n = 0;
            for (Partial p : partials.values()) if (p.sender.equals(sender)) n++;
            return n;
        }

        private void evictExpired(long now) {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            while (it.hasNext()) {
                if (now - it.next().getValue().createdAt > PARTIAL_TIMEOUT_MS) it.remove();
            }
        }
    }
}
