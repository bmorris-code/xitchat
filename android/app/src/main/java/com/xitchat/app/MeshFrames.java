package com.xitchat.app;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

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
    /** Smallest legal chunk: ATT MTU 23 gives a 20-byte write payload, minus the 10-byte header. */
    public static final int MIN_CHUNK_BYTES = 10;
    /** Most frames a legal message can need: ceil(MAX_MESSAGE_BYTES / MIN_CHUNK_BYTES) = 6554. */
    public static final int MAX_FRAMES = (MAX_MESSAGE_BYTES + MIN_CHUNK_BYTES - 1) / MIN_CHUNK_BYTES;
    public static final long PARTIAL_TIMEOUT_MS = 30_000L;
    public static final int MAX_PARTIALS_PER_SENDER = 8;
    /** Cap on partial messages held at once, across all senders. */
    public static final int MAX_PARTIALS_TOTAL = 64;
    /** Cap on chunk bytes held at once, across all senders (oldest partials are evicted first). */
    public static final int MAX_BUFFERED_BYTES = 1024 * 1024;
    private static final long EVICT_SCAN_INTERVAL_MS = 1_000L;

    private static final SecureRandom RANDOM = new SecureRandom();

    private MeshFrames() {}

    /** Splits a message into frames whose total size is at most {@code maxFrameSize} bytes. */
    public static List<byte[]> encode(byte[] message, int maxFrameSize) {
        if (message == null) throw new IllegalArgumentException("message is null");
        if (message.length > MAX_MESSAGE_BYTES) {
            throw new IllegalArgumentException("message too large: " + message.length + " bytes");
        }
        int chunkSize = maxFrameSize - HEADER_SIZE;
        if (chunkSize < MIN_CHUNK_BYTES) throw new IllegalArgumentException("frame size too small: " + maxFrameSize);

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

    /**
     * Thread-safe reassembler keyed by sender address + msgId.
     *
     * Memory is bounded no matter what a peer sends:
     * - a frame's {@code count} must be at most {@link #MAX_FRAMES}, and a full-size chunk must not
     *   imply a message larger than {@link #MAX_MESSAGE_BYTES} ((count - 1) * chunk length);
     * - chunk slots are allocated lazily as frames arrive, never up front from {@code count};
     * - at most {@link #MAX_PARTIALS_PER_SENDER} partials per sender and {@link #MAX_PARTIALS_TOTAL}
     *   overall, and at most {@link #MAX_BUFFERED_BYTES} of chunk data overall: when a new partial or
     *   chunk would exceed these, the oldest partials are evicted first.
     * BLE traffic is slow, so a single lock around {@link #accept} is cheap and keeps the limits exact.
     */
    public static final class Reassembler {
        private final Map<String, Partial> partials = new LinkedHashMap<>(); // insertion order = age
        private long bufferedBytes;
        private boolean scannedOnce;
        private long lastEvictScan;

        private static final class Partial {
            final String sender;
            final int count;
            final long createdAt;
            final Map<Integer, byte[]> chunks = new HashMap<>();
            int totalBytes;

            Partial(String sender, int count, long now) {
                this.sender = sender;
                this.count = count;
                this.createdAt = now;
            }
        }

        /**
         * Feeds one frame. Returns the complete message bytes when the last missing frame arrives,
         * otherwise null. Malformed, oversized or duplicate frames are dropped (return null).
         */
        public synchronized byte[] accept(String sender, byte[] frame, long now) {
            if (!scannedOnce || now - lastEvictScan >= EVICT_SCAN_INTERVAL_MS || now < lastEvictScan) {
                evictExpired(now);
                lastEvictScan = now;
                scannedOnce = true;
            }
            if (sender == null || frame == null || frame.length < HEADER_SIZE) return null;
            if (frame[0] != MAGIC || frame[1] != VERSION) return null;

            int msgId = ((frame[2] & 0xFF) << 24) | ((frame[3] & 0xFF) << 16) | ((frame[4] & 0xFF) << 8) | (frame[5] & 0xFF);
            int index = ((frame[6] & 0xFF) << 8) | (frame[7] & 0xFF);
            int count = ((frame[8] & 0xFF) << 8) | (frame[9] & 0xFF);
            if (count < 1 || count > MAX_FRAMES || index >= count) return null;

            int len = frame.length - HEADER_SIZE;
            if (len > MAX_MESSAGE_BYTES) return null;
            if (count == 1) {
                return Arrays.copyOfRange(frame, HEADER_SIZE, frame.length);
            }
            if (len < 1) return null;
            boolean last = index == count - 1;
            // Every frame but the last carries a full chunk, so a non-last chunk fixes the message size.
            if (!last && (long) (count - 1) * len > MAX_MESSAGE_BYTES) return null;
            if (!last && len < MIN_CHUNK_BYTES) return null;

            String key = sender + "#" + msgId;
            Partial p = partials.get(key);
            if (p == null) {
                if (countForSender(sender) >= MAX_PARTIALS_PER_SENDER) return null;
                while (partials.size() >= MAX_PARTIALS_TOTAL) evictOldest();
                p = new Partial(sender, count, now);
                partials.put(key, p);
            }
            if (p.count != count) { remove(key, p); return null; }
            if (p.chunks.containsKey(index)) return null; // duplicate
            if (p.totalBytes + len > MAX_MESSAGE_BYTES) { remove(key, p); return null; }

            // Keep the global buffer bounded; never evict the partial being filled.
            while (bufferedBytes + len > MAX_BUFFERED_BYTES && evictOldestExcept(key)) { /* evict */ }
            if (bufferedBytes + len > MAX_BUFFERED_BYTES) { remove(key, p); return null; }

            p.chunks.put(index, Arrays.copyOfRange(frame, HEADER_SIZE, frame.length));
            p.totalBytes += len;
            bufferedBytes += len;
            if (p.chunks.size() < count) return null;

            remove(key, p);
            byte[] out = new byte[p.totalBytes];
            int pos = 0;
            for (int i = 0; i < count; i++) {
                byte[] c = p.chunks.get(i);
                System.arraycopy(c, 0, out, pos, c.length);
                pos += c.length;
            }
            return out;
        }

        /** Drops all partial messages from a sender (e.g. on disconnect). */
        public synchronized void clearSender(String sender) {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            while (it.hasNext()) {
                Partial p = it.next().getValue();
                if (p.sender.equals(sender)) { bufferedBytes -= p.totalBytes; it.remove(); }
            }
        }

        public synchronized int size() { return partials.size(); }

        /** Chunk bytes currently held across all partials. */
        public synchronized long bufferedBytes() { return bufferedBytes; }

        private void remove(String key, Partial p) {
            if (partials.remove(key) != null) bufferedBytes -= p.totalBytes;
        }

        private void evictOldest() {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            if (!it.hasNext()) return;
            bufferedBytes -= it.next().getValue().totalBytes;
            it.remove();
        }

        private boolean evictOldestExcept(String keepKey) {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<String, Partial> e = it.next();
                if (e.getKey().equals(keepKey)) continue;
                bufferedBytes -= e.getValue().totalBytes;
                it.remove();
                return true;
            }
            return false;
        }

        private int countForSender(String sender) {
            int n = 0;
            for (Partial p : partials.values()) if (p.sender.equals(sender)) n++;
            return n;
        }

        private void evictExpired(long now) {
            Iterator<Map.Entry<String, Partial>> it = partials.entrySet().iterator();
            while (it.hasNext()) {
                Partial p = it.next().getValue();
                if (now - p.createdAt > PARTIAL_TIMEOUT_MS) { bufferedBytes -= p.totalBytes; it.remove(); }
            }
        }
    }
}
