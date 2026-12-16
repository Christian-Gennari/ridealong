FROM rust:1-bookworm AS driver-build
WORKDIR /build/driver
COPY driver/Cargo.toml driver/Cargo.lock ./
COPY driver/src src
RUN cargo build --release --locked

FROM node:24-bookworm-slim

# Changing this refreshes Brave. See "ridealong update".
ARG REFRESH=0
RUN echo "refresh $REFRESH" \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends curl ca-certificates \
 && curl -fsSLo /usr/share/keyrings/brave-browser-archive-keyring.gpg \
      https://brave-browser-apt-release.s3.brave.com/brave-browser-archive-keyring.gpg \
 && curl -fsSLo /etc/apt/sources.list.d/brave-browser-release.sources \
      https://brave-browser-apt-release.s3.brave.com/brave-browser.sources \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      brave-browser xvfb x11vnc matchbox-window-manager procps \
      dbus at-spi2-core xclip xdg-utils xterm \
      xfwm4 xfce4-panel xfdesktop4 xfconf xfce4-terminal thunar \
      mousepad ristretto galculator adwaita-icon-theme \
      fonts-dejavu-core fonts-liberation fonts-noto-color-emoji fonts-wqy-microhei \
 && dpkg --force-depends --purge libgl1-mesa-dri libglx-mesa0 libllvm15 libz3-4 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* \
      /opt/brave.com/brave/chrome-management-service

WORKDIR /app
COPY viewer/package.json viewer/package-lock.json viewer/
COPY mcp/package.json mcp/package-lock.json mcp/
RUN cd viewer && npm ci --omit=dev --silent --no-audit --no-fund \
 && cd ../mcp && npm ci --omit=dev --silent --no-audit --no-fund \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.npm

COPY viewer/server.mjs viewer/rfb-filter.mjs viewer/
COPY viewer/public viewer/public
COPY mcp/ridealong-mcp.mjs mcp/
COPY shared shared
COPY desktop desktop
COPY skills skills
COPY voice voice
COPY ridealong-cursor ridealong-cursor
COPY docker/supervise.mjs ./
COPY docker/xfce xfce
COPY docker/gtk-3.0/settings.ini /etc/gtk-3.0/settings.ini
COPY docker/ridealong-mcp /usr/local/bin/ridealong-mcp
COPY --from=driver-build /build/driver/target/release/ridealong-desktop /usr/local/bin/ridealong-desktop

# Brave keeps running a cached background script unless its file name changes,
# even across version bumps, so every build gets a new name.
RUN STAMP=$(date +%s) \
 && mv ridealong-cursor/background.js "ridealong-cursor/background-$STAMP.js" \
 && sed -i "s/\"background.js\"/\"background-$STAMP.js\"/; s/\"version\": \"\([0-9]*\.[0-9]*\)\.[0-9]*\"/\"version\": \"\1.$(( STAMP % 60000 ))\"/" ridealong-cursor/manifest.json

ARG VERSION=dev
ARG BUILT=0
ENV LANG=C.UTF-8 RIDEALONG_VERSION=$VERSION RIDEALONG_BUILT=$BUILT HOME=/tmp/home DISPLAY=:99 RIDEALONG_INIT_SOCK=/tmp/ridealong/init.sock RIDEALONG_DESKTOP_SOCK=/tmp/ridealong/desktop.sock DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/ridealong/dbus.sock
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD curl -fsS -m 4 http://127.0.0.1:9222/json/version >/dev/null && curl -fsS -m 4 "http://127.0.0.1:${VIEWER_PORT:-6086}/api/health" >/dev/null
ENTRYPOINT ["/usr/local/bin/ridealong-desktop", "init", "--registry-sock", "/tmp/ridealong/init.sock", "--"]
CMD ["node", "/app/supervise.mjs"]
