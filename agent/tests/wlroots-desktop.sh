#!/bin/sh
# End to end against a headless Sway (a wlroots compositor, like Hyprland). Run inside Debian
# with sway, foot and ffmpeg, as an ordinary user (Sway refuses root). The argument is the built
# test binary: `cargo test -p remotehub-agent --lib --no-run` prints its path.
set -eu
export XDG_RUNTIME_DIR="$(mktemp -d)" WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman
chmod 700 "$XDG_RUNTIME_DIR"
typed="$XDG_RUNTIME_DIR/typed"
cat > "$XDG_RUNTIME_DIR/sway.conf" <<CONF
output HEADLESS-1 resolution 1280x720
default_border none
exec foot -o colors.background=00aa00 -e sh -c 'cat > $typed'
CONF
sway -c "$XDG_RUNTIME_DIR/sway.conf" > "$XDG_RUNTIME_DIR/sway.log" 2>&1 &
sway=$!
trap 'kill $sway 2>/dev/null || true' EXIT
sleep 3
# WAYLAND_DISPLAY is deliberately unset: the background service may not have it either.
unset WAYLAND_DISPLAY
REMOTEHUB_REAL_WLROOTS=1 REMOTEHUB_TYPED="$typed" \
  "$1" a_real_compositor --nocapture || { cat "$XDG_RUNTIME_DIR/sway.log"; exit 1; }
# A point away from the pointer (which was moved to the middle) is the green terminal.
rgb=$(ffmpeg -hide_banner -loglevel error -i "$typed.h264" -vf 'crop=2:2:iw*3/4:ih*3/4,format=rgb24' -f rawvideo - | tail -c 3 | od -An -tu1)
echo "background pixel (R G B): $rgb"
echo "$rgb" | awk '{ exit !($1 < 60 && $2 > 130 && $3 < 60) }'
if [ -n "${KEEP:-}" ]; then ffmpeg -hide_banner -loglevel error -y -i "$typed.h264" -update 1 "$KEEP"; fi
echo PASS
