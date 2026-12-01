#!/bin/bash
# xLight VNC — Codespace test-stack setup.
#
# Installs the slim XFCE + TigerVNC + PulseAudio + websockify stack, fetches
# the binary assets that cannot live in this repo as text (fonts, sounds,
# upstream docs), regenerates the xLight PNG icons from the SVG logo,
# downloads the test music track, and starts the whole stack:
#   VNC :1 (5901) -> websockify 6080 (serves this repo's xLight client)
#   audio-proxy 5711 + audio-server 5712 (Opus music from the null sink)
#   tunl-server 6081 (optional, only if node is present — Share panel)
#
# Run:  bash codespace-setup.sh        (also runs automatically at
#                                        Codespace creation via .devcontainer)
# Then open: https://${CODESPACE_NAME}-6080.app.github.dev/xlight.html
# VNC password (throwaway test credential): xlight12
#
# Nothing here touches the user's VPS. No secrets are written anywhere.
set -u
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="$REPO_DIR/run"
mkdir -p "$RUN_DIR"
LOG="$RUN_DIR/codespace-setup.log"
exec > >(tee -a "$LOG") 2>&1
echo "=== xLight VNC Codespace setup — $(date) ==="
echo "Repo: $REPO_DIR"

# ---------------------------------------------------------------- packages
if command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
echo "--- installing packages (apt) ---"
$SUDO apt-get update -qq
$SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    pulseaudio pulseaudio-utils \
    xfce4-session xfwm4 xfce4-panel xfce4-terminal thunar mousepad dbus-x11 openbox \
    socat ffmpeg \
    tigervnc-standalone-server tigervnc-tools \
    python3-venv python3-websockify \
    librsvg2-bin imagemagick \
    curl ca-certificates git
echo "Packages installed."

# ------------------------------------------------- binary assets (upstream)
# The GitHub connector can only push UTF-8 text, so binary assets (fonts,
# bell sounds, RFB docs) are fetched from the public upstream noVNC repo.
if [ ! -f "$REPO_DIR/app/styles/Orbitron700.woff" ]; then
    echo "--- fetching binary assets from upstream noVNC ---"
    rm -rf /tmp/novnc-upstream
    git clone --depth 1 https://github.com/novnc/noVNC.git /tmp/novnc-upstream
    cp /tmp/novnc-upstream/app/styles/Orbitron700.ttf \
       /tmp/novnc-upstream/app/styles/Orbitron700.woff "$REPO_DIR/app/styles/" 2>/dev/null || true
    cp /tmp/novnc-upstream/app/sounds/bell.mp3 \
       /tmp/novnc-upstream/app/sounds/bell.oga "$REPO_DIR/app/sounds/" 2>/dev/null || true
    cp /tmp/novnc-upstream/docs/rfbproto-*.pdf "$REPO_DIR/docs/" 2>/dev/null || true
    rm -rf /tmp/novnc-upstream
    echo "Binary assets fetched."
fi

# ------------------------------------------------- regenerate xLight icons
# Best effort only — the SVG logo is the source of truth and is already in
# the repo; missing PNGs only affect apple-touch icons / favicon extras.
if command -v rsvg-convert >/dev/null 2>&1; then
    echo "--- regenerating xLight PNG icons from SVG ---"
    SVG="$REPO_DIR/app/images/icons/xlight-logo.svg"
    ICONS="$REPO_DIR/app/images/icons"
    if [ -f "$SVG" ]; then
        for size in 32 192 512; do
            rsvg-convert -w "$size" -h "$size" "$SVG" -o "$ICONS/xlight-logo-$size.png" 2>/dev/null || true
        done
        for size in 40 58 60 80 87 120 152 167 180; do
            rsvg-convert -w "$size" -h "$size" "$SVG" -o "$ICONS/xlight-ios-$size.png" 2>/dev/null || true
        done
        if command -v convert >/dev/null 2>&1 && [ -f "$ICONS/xlight-logo-32.png" ]; then
            convert "$ICONS/xlight-logo-32.png" "$ICONS/xlight-logo-192.png" \
                "$ICONS/xlight-logo-512.png" "$ICONS/xlight.ico" 2>/dev/null || true
        fi
        echo "Icons regenerated (best effort)."
    fi
fi

# ------------------------------------------------- test music (CC-BY 3.0)
mkdir -p "$REPO_DIR/music"
if [ ! -s "$REPO_DIR/music/kevin-macleod-carefree.ogg" ]; then
    echo "--- downloading test music (Kevin MacLeod — Carefree, CC-BY 3.0) ---"
    curl -fsSL -o "$REPO_DIR/music/kevin-macleod-carefree.ogg" \
        "https://upload.wikimedia.org/wikipedia/commons/5/58/Kevin_MacLeod_-_Carefree.ogg" \
        || echo "WARNING: music download failed — audio will have no track to play."
fi

# ------------------------------------------------- VNC desktop
mkdir -p ~/.vnc
echo "xlight123" | vncpasswd -f > ~/.vnc/passwd
chmod 600 ~/.vnc/passwd
cat > ~/.vnc/xstartup <<'EOF'
#!/bin/sh
unset SESSION_MANAGER
unset DBUS_SESSION_BUS_ADDRESS
if command -v startxfce4 >/dev/null 2>&1; then
  exec startxfce4
elif command -v openbox-session >/dev/null 2>&1; then
  exec openbox-session
elif command -v openbox >/dev/null 2>&1; then
  exec openbox
else
  xterm &
  exec /bin/sh
fi
EOF
chmod +x ~/.vnc/xstartup
if ! vncserver -list 2>/dev/null | grep -q ":1"; then
    echo "--- starting TigerVNC :1 (1280x720x16, localhost only) ---"
    vncserver :1 -localhost -geometry 1280x720 -depth 16 \
        > "$RUN_DIR/vncserver.log" 2>&1
fi

# ------------------------------------------------- PulseAudio + music
echo "--- starting PulseAudio + null sink xlight_out ---"
pulseaudio --check 2>/dev/null || pulseaudio --start \
    --log-target=file:"$RUN_DIR/pulseaudio.log" 2>/dev/null || true
bash "$REPO_DIR/host/pulse-setup.sh" --test-seconds 1 \
    > "$RUN_DIR/pulse-setup.log" 2>&1 || cat "$RUN_DIR/pulse-setup.log"
if ! pgrep -f "kevin-macleod-carefree" >/dev/null 2>&1; then
    echo "--- starting music loop into xlight_out ---"
    nohup ffmpeg -re -stream_loop -1 \
        -i "$REPO_DIR/music/kevin-macleod-carefree.ogg" \
        -f pulse -device xlight_out -ac 2 -ar 48000 -nostdin xlight_out \
        > "$RUN_DIR/ffmpeg-play.log" 2>&1 &
    echo $! > "$RUN_DIR/ffmpeg-play.pid"
fi

# ------------------------------------------------- audio server + proxy
echo "--- starting xLight audio server (5712) + proxy (5711) ---"
if [ ! -x "$REPO_DIR/host/.venv/bin/python" ]; then
    python3 -m venv "$REPO_DIR/host/.venv"
    "$REPO_DIR/host/.venv/bin/pip" install -q --upgrade pip
    "$REPO_DIR/host/.venv/bin/pip" install -q "aiortc==1.17.0"
fi
if ! ss -ltn 2>/dev/null | grep -q ":5712"; then
    cd "$REPO_DIR"
    nohup ./host/.venv/bin/python host/audio-server.py \
        --monitor xlight_out.monitor --port 5712 --stun '' \
        > "$RUN_DIR/audio-server.log" 2>&1 &
    echo $! > "$RUN_DIR/audio-server.pid"
fi
if ! ss -ltn 2>/dev/null | grep -q ":5711"; then
    cd "$REPO_DIR"
    nohup env XLIGHT_AUDIO_ENCODER=ffmpeg \
        ./host/audio-proxy.sh --monitor xlight_out.monitor --port 5711 \
        > "$RUN_DIR/audio-proxy.log" 2>&1 &
    echo $! > "$RUN_DIR/audio-proxy.pid"
fi

# ------------------------------------------------- websockify (the gateway)
echo "--- starting websockify on 0.0.0.0:6080 ---"
cat > "$RUN_DIR/token.cfg" <<'EOF'
audio: 127.0.0.1:5711
audio-signal: 127.0.0.1:5712
vnc: 127.0.0.1:5901
EOF
if ! ss -ltn 2>/dev/null | grep -q ":6080"; then
    nohup websockify --web="$REPO_DIR" \
        --token-plugin TokenFile --token-source="$RUN_DIR/token.cfg" \
        0.0.0.0:6080 > "$RUN_DIR/websockify.log" 2>&1 &
    echo $! > "$RUN_DIR/websockify.pid"
fi
# ------------------------------------------------- tunl share service (optional)
# The sidebar Share (tunl) panel talks to host/tunl-server.mjs on
# port 6081. Only started when node is present; a missing node/npm
# never breaks the rest of the setup.
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    echo "--- installing + starting tunl share service (6081) ---"
    (cd "$REPO_DIR/host" && npm install --no-audit --no-fund \
        > "$RUN_DIR/tunl-install.log" 2>&1) || \
        echo "WARNING: tunl deps failed to install — Share panel will show the service as unreachable."
    if ! ss -ltn 2>/dev/null | grep -q ":6081"; then
        cd "$REPO_DIR"
        nohup node host/tunl-server.mjs \
            > "$RUN_DIR/tunl-server.log" 2>&1 &
        echo $! > "$RUN_DIR/tunl-server.pid"
    fi
else
    echo "--- node not found: skipping tunl share service (Share panel will be unreachable) ---"
fi

sleep 2
echo
echo "--- status ---"
ss -ltn 2>/dev/null | grep -E ':5901|:5711|:5712|:6080|:6081' || true
curl -s -o /dev/null -w "xlight.html: %{http_code}\n" http://127.0.0.1:6080/xlight.html
curl -s http://127.0.0.1:5712/ || true
echo
if [ -n "${CODESPACE_NAME:-}" ]; then
    echo "OPEN THIS URL: https://${CODESPACE_NAME}-6080.app.github.dev/xlight.html"
else
    echo "OPEN THIS URL: http://localhost:6080/xlight.html  (or the Codespace forwarded port 6080)"
fi
echo "VNC password (throwaway test credential): xlight12"
echo "=== setup done ==="
