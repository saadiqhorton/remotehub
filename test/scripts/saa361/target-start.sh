#!/bin/sh
# SAA-361: MODE=vnc starts four Xvnc desktops (5901-5904); MODE=rdp starts xrdp on 3389.
set -e
# A restarted container keeps its filesystem; drop the last boot's locks.
rm -rf /tmp/.X*-lock /tmp/.X11-unix /var/run/xrdp/*.pid
if [ "$MODE" = vnc ]; then
  printf 'Saa361pw' | tigervncpasswd -f > /tmp/vncpw
  for n in 1 2 3 4; do
    Xtigervnc ":$n" -rfbport "590$n" -rfbauth /tmp/vncpw -SecurityTypes VncAuth -geometry 1280x720 -depth 24 -AlwaysShared -localhost=0 &
    DISPLAY=":$n" latapp &
  done
  wait
else
  mkdir -p /run/xrdp
  /usr/sbin/xrdp-sesman --nodaemon &
  exec /usr/sbin/xrdp --nodaemon
fi
