# Changelog

## Unreleased

- **Desktop (RemoteHub stream)**: a computer whose RemoteHub agent reports `desktop.nativeStream` can show its own screen
  in the browser (H.264 from the agent, decoded with WebCodecs). It is a fourth desktop connection, chosen per computer; Auto
  uses it only after RDP and VNC. RDP and VNC are unchanged. Keyboard, pointer and wheel are forwarded only while the picture
  has focus, and held keys and buttons are released on blur, on Disconnect and on close. Needs a secure page and a recent
  Chrome or Edge. Wire contract: [docs/native-stream.md](docs/native-stream.md). Linux agents only in this version.
- **Agent builds**: the server checks each agent build in `HELPER_DIR` against `SHA256SUMS` before sending it
  to a computer. A build that differs is refused with a plain message and nothing is uploaded. A missing
  `SHA256SUMS` still sends the build, with a warning in the server log. `npm run build-agent` writes
  `SHA256SUMS`. A new release workflow (`helper-release`) publishes the four builds with `SHA256SUMS` on a
  version tag. See [agent/README.md](agent/README.md#build-checks-saa-335).
- **Files**: a computer whose agent is connected outbound (registered with RemoteHub) now shows LIVE and
  updates on create, rename and delete without polling. Agents older than this keep polling.
- **Files**: a per-computer setting, off by default, starts the temporary connection when Files opens
  (skipped while the installed agent is connected; never retried after a failure or a Stop).
- **Temporary helper**: hosts with leftover helper folders start faster. Folders the cleanup chose
  to keep are remembered for a while instead of being re-scanned on every start.
- **Agent**: a `hello` without `params.protocol` is now refused. A deleted watched folder no longer
  holds one of the 32 watch slots. Update and restart agents to get both.
- **Desktop (VNC)**: typing lags less while video plays. VNC sessions now ask for the `tight`
  encoding and 24-bit color (was 16-bit). The picture tradeoff: photos and video may be sent as
  JPEG and are no longer pixel-exact. `REMOTEHUB_VNC_ENCODINGS` overrides the list. See
  [deploy/guacd.md](deploy/guacd.md#vnc-saa-361).
- **Desktop**: a refused Windows (RDP) sign-in now says so instead of "ran into a problem".
- **Agent**: while an agent is connected, the host's `capabilities.agent.available` is `true` (also in the MCP
  host list). Stopping the server no longer waits about 3 s for an agent that ignores the close. An outbound
  agent whose `wss://` certificate has no trusted issuer (usually a missing `--tls-ca`) stops with exit status 2
  after 10 tries instead of retrying forever.

## 0.1.0 — first public release

- **Terminal**: SSH sessions in tabs with host-key pinning on first connect.
- **Files**: SFTP browsing, recursive name search, viewing, upload, download, rename, and delete.
- **Desktop**: VNC and RDP in the browser through a pinned guacd build, with RDP certificate pinning,
  automatic resize fallback, reconnect, and remote sound.
- **Agent**: optional Rust agent (persistent service or temporary helper) for live file events and
  desktop sound on Linux, macOS, and Windows, installable from RemoteHub with one click.
- **MCP**: OAuth-protected remote MCP endpoint (authorization code + PKCE, dynamic client
  registration) exposing host listing, file read/write, and opt-in Windows command execution on
  owner-selected connected computers.
- **Deploy**: one-command Docker Compose stack, plus Caddy and nginx reverse-proxy configs.
