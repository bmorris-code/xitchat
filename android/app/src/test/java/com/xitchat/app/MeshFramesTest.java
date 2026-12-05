package com.xitchat.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Random;

import org.junit.Test;

public class MeshFramesTest {

    private static byte[] randomBytes(int n) {
        byte[] b = new byte[n];
        new Random(42).nextBytes(b);
        return b;
    }

    @Test
    public void singleFrameRoundTrip() {
        byte[] msg = "hello mesh 👋".getBytes(StandardCharsets.UTF_8);
        List<byte[]> frames = MeshFrames.encode(msg, 514);
        assertEquals(1, frames.size());
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        assertArrayEquals(msg, r.accept("AA", frames.get(0), 0));
    }

    @Test
    public void multiFrameRoundTripAtDefaultMtu() {
        byte[] msg = randomBytes(5000);
        List<byte[]> frames = MeshFrames.encode(msg, 20); // MTU 23 -> 20-byte ATT payload
        for (byte[] f : frames) assertEquals(true, f.length <= 20);
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        byte[] out = null;
        for (byte[] f : frames) out = r.accept("AA", f, 0);
        assertArrayEquals(msg, out);
        assertEquals(0, r.size());
    }

    @Test
    public void outOfOrderAndDuplicateFrames() {
        byte[] msg = randomBytes(1000);
        List<byte[]> frames = new java.util.ArrayList<>(MeshFrames.encode(msg, 100));
        Collections.reverse(frames);
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        byte[] out = null;
        for (int i = 0; i < frames.size(); i++) {
            byte[] res = r.accept("AA", frames.get(i), 0);
            if (i == 0) assertNull(r.accept("AA", frames.get(0), 0)); // duplicate ignored
            if (res != null) out = res;
        }
        assertArrayEquals(msg, out);
    }

    @Test
    public void interleavedSendersDoNotMix() {
        byte[] a = randomBytes(300);
        byte[] b = "second sender".getBytes(StandardCharsets.UTF_8);
        List<byte[]> fa = MeshFrames.encode(a, 50);
        List<byte[]> fb = MeshFrames.encode(b, 20);
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        byte[] outA = null, outB = null;
        int n = Math.max(fa.size(), fb.size());
        for (int i = 0; i < n; i++) {
            if (i < fa.size()) { byte[] x = r.accept("A", fa.get(i), 0); if (x != null) outA = x; }
            if (i < fb.size()) { byte[] x = r.accept("B", fb.get(i), 0); if (x != null) outB = x; }
        }
        assertArrayEquals(a, outA);
        assertArrayEquals(b, outB);
    }

    @Test
    public void expiredPartialsAreDropped() {
        List<byte[]> frames = MeshFrames.encode(randomBytes(200), 50);
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        r.accept("A", frames.get(0), 0);
        assertEquals(1, r.size());
        r.accept("A", new byte[] {1, 2, 3}, MeshFrames.PARTIAL_TIMEOUT_MS + 1); // triggers eviction
        assertEquals(0, r.size());
    }

    @Test
    public void malformedFramesIgnored() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        assertNull(r.accept("A", new byte[] {0x58}, 0));
        assertNull(r.accept("A", "{\"legacy\":\"json\"}".getBytes(StandardCharsets.UTF_8), 0));
    }

    @Test(expected = IllegalArgumentException.class)
    public void oversizedMessageRejected() {
        MeshFrames.encode(new byte[MeshFrames.MAX_MESSAGE_BYTES + 1], 514);
    }
    private static byte[] header(int msgId, int index, int count, int chunkLen) {
        byte[] f = new byte[MeshFrames.HEADER_SIZE + chunkLen];
        f[0] = MeshFrames.MAGIC; f[1] = MeshFrames.VERSION;
        f[2] = (byte) (msgId >>> 24); f[3] = (byte) (msgId >>> 16); f[4] = (byte) (msgId >>> 8); f[5] = (byte) msgId;
        f[6] = (byte) (index >>> 8); f[7] = (byte) index;
        f[8] = (byte) (count >>> 8); f[9] = (byte) count;
        return f;
    }

    @Test
    public void hugeFrameCountRejected() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        // count = 65535 exceeds MAX_FRAMES (6554): nothing is held.
        assertNull(r.accept("A", header(1, 0, 0xFFFF, 10), 0));
        assertEquals(0, r.size());
        assertEquals(0L, r.bufferedBytes());
    }

    @Test
    public void countImplyingOversizedMessageRejected() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        // 1000 frames of 500-byte chunks would be ~500 KB > 64 KB.
        assertNull(r.accept("A", header(2, 0, 1000, 500), 0));
        assertEquals(0, r.size());
    }

    @Test
    public void undersizedNonLastChunkRejected() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        assertNull(r.accept("A", header(3, 0, 5, 1), 0));
        assertEquals(0, r.size());
    }

    @Test
    public void partialsPerSenderAndTotalAreCapped() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        for (int i = 0; i < 20; i++) r.accept("A", header(100 + i, 0, 3, 10), 0);
        assertEquals(MeshFrames.MAX_PARTIALS_PER_SENDER, r.size());
        MeshFrames.Reassembler r2 = new MeshFrames.Reassembler();
        for (int s = 0; s < 200; s++) r2.accept("S" + s, header(7, 0, 3, 10), s);
        assertEquals(MeshFrames.MAX_PARTIALS_TOTAL, r2.size());
    }

    @Test
    public void globalBufferIsBoundedAndOldestEvicted() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        // Each sender holds 2 chunks of 20,000 bytes of a 4-frame message (~80 KB total is too big),
        // so use 3 frames of 20,000 bytes (60 KB) and send 2 of 3 from many senders.
        for (int s = 0; s < 100; s++) {
            r.accept("S" + s, header(9, 0, 3, 20000), s);
            r.accept("S" + s, header(9, 1, 3, 20000), s);
            org.junit.Assert.assertTrue(r.bufferedBytes() <= MeshFrames.MAX_BUFFERED_BYTES);
        }
        // A fresh complete message still gets through after the flood.
        byte[] msg = randomBytes(3000);
        byte[] out = null;
        for (byte[] f : MeshFrames.encode(msg, 514)) out = r.accept("GOOD", f, 200);
        assertArrayEquals(msg, out);
    }

    @Test
    public void bufferedBytesReturnToZeroAfterCompletionAndClear() {
        MeshFrames.Reassembler r = new MeshFrames.Reassembler();
        byte[] msg = randomBytes(2000);
        List<byte[]> frames = MeshFrames.encode(msg, 100);
        for (byte[] f : frames) r.accept("A", f, 0);
        assertEquals(0L, r.bufferedBytes());
        r.accept("B", frames.get(0), 0);
        org.junit.Assert.assertTrue(r.bufferedBytes() > 0);
        r.clearSender("B");
        assertEquals(0L, r.bufferedBytes());
        assertEquals(0, r.size());
    }

    @Test(expected = IllegalArgumentException.class)
    public void frameSizeBelowMinimumRejected() {
        MeshFrames.encode(new byte[100], MeshFrames.HEADER_SIZE + MeshFrames.MIN_CHUNK_BYTES - 1);
    }
}