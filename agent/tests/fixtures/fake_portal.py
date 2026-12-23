#!/usr/bin/env python3
"""A fake org.freedesktop.portal.Desktop for SAA-316 tests, run on a private session bus.

It implements the calls the agent makes, with the shapes from the upstream specs
(flatpak/xdg-desktop-portal data/*.xml): RemoteDesktop CreateSession, SelectDevices, Start and the
Notify* methods; ScreenCast SelectSources and OpenPipeWireRemote; Request.Response and Close;
Session.Close; and org.freedesktop.DBus.Properties.Get for the Available* properties.

It is NOT a real portal and asks nobody anything. The answer to each Start is read from the
control file named by FAKE_PORTAL_CONTROL: "allow", "deny" or "hang" (no answer). Every call is
appended to FAKE_PORTAL_LOG, one line each, so the test can check what the agent sent.
"""
import os
import socket

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

LOG = os.environ["FAKE_PORTAL_LOG"]
CONTROL = os.environ["FAKE_PORTAL_CONTROL"]
PORTAL = "org.freedesktop.portal.Desktop"
ROOT = "/org/freedesktop/portal/desktop"
RD = "org.freedesktop.portal.RemoteDesktop"
SC = "org.freedesktop.portal.ScreenCast"
REQ = "org.freedesktop.portal.Request"
SES = "org.freedesktop.portal.Session"
STATE = {"restore": None, "restores": 0, "keep": [], "persist": None, "select_restore": None}


def log(*parts):
    with open(LOG, "a") as handle:
        handle.write(" ".join(str(part) for part in parts) + "\n")


def mode():
    with open(CONTROL) as handle:
        return handle.read().strip()


def sanitize(sender):
    return sender.lstrip(":").replace(".", "_")


class Request(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, path)

    @dbus.service.method(REQ, in_signature="", out_signature="")
    def Close(self):
        log("request-close", self._object_path)

    @dbus.service.signal(REQ, signature="ua{sv}")
    def Response(self, response, results):
        pass


class Session(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, path)

    @dbus.service.method(SES, in_signature="", out_signature="")
    def Close(self):
        log("session-close", self._object_path)


class Portal(dbus.service.Object):
    def __init__(self, bus):
        super().__init__(bus, ROOT)
        self.bus = bus

    def request_path(self, sender, options):
        return "%s/request/%s/%s" % (ROOT, sanitize(sender), str(options["handle_token"]))

    def new_request(self, sender, options):
        path = self.request_path(sender, options)
        return Request(self.bus, path), path

    def answer(self, request, response, results, delay_ms=50):
        """Emit the Response later, after the method call has returned, like a real portal."""
        def emit():
            request.Response(dbus.UInt32(response), results)
            return False

        GLib.timeout_add(delay_ms, emit)

    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        if interface == RD and name == "AvailableDeviceTypes":
            return dbus.UInt32(3)
        if interface == SC and name == "AvailableSourceTypes":
            return dbus.UInt32(1)
        if interface == SC and name == "AvailableCursorModes":
            return dbus.UInt32(7)
        if interface in (RD, SC):
            raise dbus.exceptions.DBusException(
                "No such property %s" % name, name="org.freedesktop.DBus.Error.InvalidArgs")
        raise dbus.exceptions.DBusException(
            "No such interface %s" % interface, name="org.freedesktop.DBus.Error.InvalidArgs")

    @dbus.service.method(RD, in_signature="a{sv}", out_signature="o", sender_keyword="sender")
    def CreateSession(self, options, sender):
        request, path = self.new_request(sender, options)
        session_token = str(options.get("session_handle_token", "s"))
        session_path = "%s/session/%s/%s" % (ROOT, sanitize(sender), session_token)
        session = Session(self.bus, session_path)
        STATE["keep"].append(session)
        log("create-session", session_path)
        self.answer(request, 0, {"session_handle": session_path})
        return dbus.ObjectPath(path)

    @dbus.service.method(RD, in_signature="oa{sv}", out_signature="o", sender_keyword="sender")
    def SelectDevices(self, session, options, sender):
        request, path = self.new_request(sender, options)
        restore = options.get("restore_token")
        STATE["persist"] = options.get("persist_mode")
        # The spec takes restore_token on SelectDevices, not on Start.
        STATE["select_restore"] = restore
        log("select-devices", "types=%s" % options.get("types"), "persist=%s" % options.get("persist_mode"),
            "restore=%s" % (restore if restore is not None else "-"))
        self.answer(request, 0, {"devices": dbus.UInt32(3)})
        return dbus.ObjectPath(path)

    @dbus.service.method(RD, in_signature="osa{sv}", out_signature="o", sender_keyword="sender")
    def Start(self, session, parent, options, sender):
        request, path = self.new_request(sender, options)
        restore = STATE.get("select_restore")
        restored = STATE["restore"] is not None and restore == STATE["restore"]
        results = {}
        if restored:
            STATE["restore"] = None
            log("start", "restored")
        else:
            current = mode()
            log("start", "dialog", current)
            if current == "hang":
                return dbus.ObjectPath(path)
            if current == "deny":
                self.answer(request, 1, {})
                return dbus.ObjectPath(path)
        STATE["restores"] += 1
        results["devices"] = dbus.UInt32(3)
        results["streams"] = dbus.Array(
            [(dbus.UInt32(42), {
                "size": dbus.Struct((dbus.Int32(1920), dbus.Int32(1080)), signature="ii"),
                "pipewire-serial": dbus.UInt64(4242),
                "source_type": dbus.UInt32(1),
            })],
            signature="(ua{sv})")
        if STATE.get("persist") is not None:
            # Persistence is granted on SelectDevices; the token comes back with Start.
            token = "tok-%d" % STATE["restores"]
            STATE["restore"] = token
            results["restore_token"] = token
        self.answer(request, 0, results)
        return dbus.ObjectPath(path)

    def notify(self, name, *values):
        log(name, *values)

    @dbus.service.method(RD, in_signature="oa{sv}udd", out_signature="")
    def NotifyPointerMotionAbsolute(self, session, options, stream, x, y):
        self.notify("motion", stream, "%.1f" % x, "%.1f" % y)

    @dbus.service.method(RD, in_signature="oa{sv}iu", out_signature="")
    def NotifyPointerButton(self, session, options, button, state):
        self.notify("button", "0x%x" % button, state)

    @dbus.service.method(RD, in_signature="oa{sv}ui", out_signature="")
    def NotifyPointerAxisDiscrete(self, session, options, axis, steps):
        self.notify("axis", axis, steps)

    @dbus.service.method(RD, in_signature="oa{sv}iu", out_signature="")
    def NotifyKeyboardKeysym(self, session, options, keysym, state):
        self.notify("keysym", "0x%x" % keysym, state)

    @dbus.service.method(SC, in_signature="oa{sv}", out_signature="o", sender_keyword="sender")
    def SelectSources(self, session, options, sender):
        request, path = self.new_request(sender, options)
        if "persist_mode" in options or "restore_token" in options:
            log("screencast-persistence-used")
        log("select-sources", "types=%s" % options.get("types"), "cursor=%s" % options.get("cursor_mode"))
        self.answer(request, 0, {})
        return dbus.ObjectPath(path)

    @dbus.service.method(SC, in_signature="oa{sv}", out_signature="h")
    def OpenPipeWireRemote(self, session, options):
        ours, theirs = socket.socketpair()
        STATE["keep"].append(theirs)
        log("open-pipewire-remote")
        return dbus.types.UnixFd(theirs.fileno())


def main():
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    name = dbus.service.BusName(PORTAL, bus=bus)
    STATE["portal"] = Portal(bus)
    log("ready", name.get_name())
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
