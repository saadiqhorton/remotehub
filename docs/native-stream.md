# RemoteHub stream (native desktop) — wire contract v1

A fourth desktop backend (`nativeStream`) served by the computer's outbound-registered
agent. Video is H.264 over the existing agent WebSocket, decoded with WebCodecs
(decision: SAA-362). Linux only in this version. RDP and VNC are unchanged.

## Agent (server to agent requests, `{id, op, params}`)

- `screen.start` `{maxWidth?: 1920, maxFps?: 30}` → `{width, height, codec}`; `codec` is a
  WebCodecs string such as `avc1.42E01F`. Errors are plain words safe to show the user.
  A second start replaces the first.
- `screen.stop` `{}` → `{}`. Also implied when the connection ends.
- `screen.input` `{events: [...]}` (at most 64) → `{}`. Ignored with an error when no screen
  capture is running. Events:
  - `{"k":"move","x":0..1,"y":0..1}` (fractions of the captured screen)
  - `{"k":"button","button":0|1|2,"down":bool}` (DOM numbering: left, middle, right)
  - `{"k":"wheel","dx":int,"dy":int}` (notches, positive = right/down)
  - `{"k":"key","code":"KeyA","down":bool}` (DOM `KeyboardEvent.code`)
  - `{"k":"releaseAll"}`
  Unknown or malformed events fail the whole request; nothing runs a shell command.
  Held keys and buttons are released on stop and on disconnect.

## Agent events

- `{"event":"screenFrame","data":"<base64 Annex-B access unit>","key":bool,"ts":<ms>}`
  One encoded frame. A key frame carries SPS and PPS. No B-frames; a key frame at least
  every 2 s. When the connection is slow the agent drops frames up to the next key frame
  and never queues more than about 1 s.
- `{"event":"screenEnd","reason":"..."}` capture stopped on its own.

An agent that can do this lists `screen.capture` in its hello `operations` and reports
`capabilities.desktop.nativeStream = true`. It must report neither when it cannot
(no graphical session, encoder missing).

## Browser ↔ server: `/ws/desktop-screen?hostId=<id>`

Same session and origin checks as `/ws/desktop-sound`; also requires the host's desktop
capability. One viewer per computer; a new one takes over and the old one is told.

- server → browser, JSON text: `{type:'format', width, height, codec}`,
  `{type:'waiting', reason}`, `{type:'unavailable', reason}`, `{type:'ended', reason}`
- server → browser, binary: 1 byte flags (bit 0 = key frame) followed by the access unit
- browser → server, JSON text: `{type:'input', events:[...]}` (validated, forwarded as `screen.input`)

The browser needs a secure context (HTTPS or localhost) for WebCodecs and must say so in
plain words otherwise. Auto selection keeps the order `rdp > vnc > nativeStream`.
