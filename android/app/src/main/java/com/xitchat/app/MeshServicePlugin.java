package com.xitchat.app;

import android.Manifest;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * JS control for the background mesh foreground service.
 *   start()           user turned "Keep mesh running in background" on (also persists the choice)
 *   stop()            user turned it off
 *   startIfEnabled()  called after launch/onboarding: starts only if the saved choice is on
 *   status()          { running, enabled, nearby, waiting }
 *   requestNotificationPermission()  Android 13+ POST_NOTIFICATIONS for the ongoing notification
 */
@CapacitorPlugin(
    name = "MeshService",
    permissions = {
        @Permission(strings = {Manifest.permission.POST_NOTIFICATIONS}, alias = "notifications")
    }
)
public class MeshServicePlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        MeshForegroundService.setKeepAliveEnabled(getContext(), true);
        String error = MeshForegroundService.start(getContext());
        if (error != null) {
            call.reject(error);
            return;
        }
        JSObject ret = status();
        ret.put("running", true); // startForegroundService is async; the service is starting
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        MeshForegroundService.setKeepAliveEnabled(getContext(), false);
        MeshForegroundService.stop(getContext());
        JSObject ret = status();
        ret.put("running", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void startIfEnabled(PluginCall call) {
        if (MeshForegroundService.isKeepAliveEnabled(getContext())
            && !MeshForegroundService.isRunning()
            && BleMeshEngine.get(getContext()).hasPermissions()) {
            String error = MeshForegroundService.start(getContext());
            if (error != null) {
                call.reject(error);
                return;
            }
            JSObject ret = status();
            ret.put("running", true); // async start in flight
            call.resolve(ret);
            return;
        }
        call.resolve(status());
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(status());
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        // Denied is fine: the service still runs, the notification is just hidden.
        ret.put("granted", getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    private JSObject status() {
        JSObject ret = new JSObject();
        ret.put("running", MeshForegroundService.isRunning());
        ret.put("enabled", MeshForegroundService.isKeepAliveEnabled(getContext()));
        int nearby = 0;
        try { nearby += BleMeshEngine.get(getContext()).connectedCount(); } catch (Exception ignored) {}
        try { nearby += WifiMeshEngine.get(getContext()).connectedCount(); } catch (Exception ignored) {}
        ret.put("nearby", nearby);
        ret.put("waiting", MeshEvents.inboxSize());
        return ret;
    }
}
