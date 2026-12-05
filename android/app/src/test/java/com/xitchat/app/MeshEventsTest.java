package com.xitchat.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;

import java.util.ArrayList;
import java.util.List;

import org.junit.Before;
import org.junit.Test;

/** Store-and-forward inbox bounds and delivery semantics. Payloads are opaque, so null data is fine. */
public class MeshEventsTest {

    private final List<String> delivered = new ArrayList<>();
    private final MeshEvents.Sink sink = (event, data) -> delivered.add(event);

    @Before
    public void reset() {
        MeshEvents.resetForTests();
        delivered.clear();
    }

    @Test
    public void buffersWhileBackgroundedAndFlushesOnResume() {
        MeshEvents.attach(MeshEvents.BLE, sink);
        MeshEvents.setAppVisible(false);
        for (int i = 0; i < 3; i++) MeshEvents.emitMessage(MeshEvents.BLE, (JSObject) null, 100);
        assertEquals(0, delivered.size());
        assertEquals(3, MeshEvents.inboxSize());

        MeshEvents.setAppVisible(true);
        assertEquals(3, delivered.size());
        assertEquals("messageReceived", delivered.get(0));
        assertEquals(0, MeshEvents.inboxSize());
        assertEquals(0, MeshEvents.inboxBytesForTests());
    }

    @Test
    public void deliversLiveWhenVisible() {
        MeshEvents.setAppVisible(true);
        MeshEvents.attach(MeshEvents.WIFI, sink);
        MeshEvents.emitMessage(MeshEvents.WIFI, (JSObject) null, 10);
        assertEquals(1, delivered.size());
        assertEquals(0, MeshEvents.inboxSize());
    }

    @Test
    public void entryBoundEvictsOldest() {
        MeshEvents.setAppVisible(false);
        for (int i = 0; i < MeshEvents.INBOX_MAX_ENTRIES + 50; i++) {
            MeshEvents.emitMessage(MeshEvents.BLE, (JSObject) null, 1);
        }
        assertEquals(MeshEvents.INBOX_MAX_ENTRIES, MeshEvents.inboxSize());
        assertEquals(MeshEvents.INBOX_MAX_ENTRIES, MeshEvents.inboxBytesForTests());
    }

    @Test
    public void byteBoundEvictsOldestButKeepsNewest() {
        MeshEvents.setAppVisible(false);
        long chunk = MeshEvents.INBOX_MAX_BYTES / 4;
        for (int i = 0; i < 10; i++) MeshEvents.emitMessage(MeshEvents.BLE, (JSObject) null, chunk);
        assertTrue(MeshEvents.inboxBytesForTests() <= MeshEvents.INBOX_MAX_BYTES);
        assertEquals(4, MeshEvents.inboxSize());

        // A single oversize frame is still kept (never drop the newest).
        MeshEvents.emitMessage(MeshEvents.BLE, (JSObject) null, MeshEvents.INBOX_MAX_BYTES * 2);
        assertEquals(1, MeshEvents.inboxSize());
    }

    @Test
    public void undeliverableSourceStaysBuffered() {
        MeshEvents.attach(MeshEvents.BLE, sink);
        MeshEvents.setAppVisible(false);
        MeshEvents.emitMessage(MeshEvents.WIFI, (JSObject) null, 5); // no WIFI sink yet
        MeshEvents.setAppVisible(true);
        assertEquals(0, delivered.size());
        assertEquals(1, MeshEvents.inboxSize());
        MeshEvents.attach(MeshEvents.WIFI, sink);
        assertEquals(1, delivered.size());
        assertEquals(0, MeshEvents.inboxSize());
    }
}
