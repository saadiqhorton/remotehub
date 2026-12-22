# SAA-361 disposable VNC/RDP test targets. Never run on a user's computer.
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libx11-dev libxtst-dev && rm -rf /var/lib/apt/lists/*
COPY latapp.c /src/latapp.c
RUN gcc -O2 -Wall -o /latapp /src/latapp.c -lX11 -lXtst

FROM debian:trixie-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xrdp xorgxrdp xserver-xorg-core tigervnc-standalone-server tigervnc-tools dbus-x11 xauth x11-xserver-utils \
    libx11-6 libxtst6 openssl procps ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /latapp /usr/local/bin/latapp
RUN for n in 1 2 3 4; do useradd -m -s /bin/bash u$n && echo "u$n:Saa361-rdp-pw" | chpasswd \
      && printf '#!/bin/sh\nexec /usr/local/bin/latapp\n' > /home/u$n/.xsession && chmod 755 /home/u$n/.xsession && chown u$n:u$n /home/u$n/.xsession; done \
 && adduser xrdp ssl-cert && echo 'allowed_users=anybody' > /etc/X11/Xwrapper.config
COPY target-start.sh /start.sh
CMD ["/bin/sh", "/start.sh"]
