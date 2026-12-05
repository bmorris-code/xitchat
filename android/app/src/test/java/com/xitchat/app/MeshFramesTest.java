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
        List<byte[]> fb = MeshFrames.encode(b, 12);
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
}
