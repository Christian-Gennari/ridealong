FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      dbus \
      dbus-x11 \
      dconf-cli \
      dconf-gsettings-backend \
      dconf-service \
      fonts-dejavu-core \
      gjs \
      gnome-shell \
      gsettings-desktop-schemas \
      gir1.2-gtk-3.0 \
      at-spi2-core \
      imagemagick \
      libglib2.0-bin \
      libpipewire-0.3-0 \
      libpipewire-0.3-modules \
      mutter \
      nodejs \
      pipewire \
      pipewire-bin \
      procps \
      psmisc \
      python3-gi \
      wireplumber \
      x11-utils \
      xdg-desktop-portal \
      xdg-desktop-portal-gnome \
      xwayland \
    && rm -rf /var/lib/apt/lists/*

COPY gtk_entry.py seed_portal_permission.py session.sh /opt/ridealong/
RUN chmod 0755 /opt/ridealong/session.sh /opt/ridealong/gtk_entry.py /opt/ridealong/seed_portal_permission.py \
    && cp /opt/ridealong/gtk_entry.py /usr/local/bin/ridealong-wayland-test-app \
    && chmod 0755 /usr/local/bin/ridealong-wayland-test-app

ENTRYPOINT ["/opt/ridealong/session.sh"]
