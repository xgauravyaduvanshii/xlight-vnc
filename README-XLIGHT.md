# xLight VNC — Codespace test

xLight VNC is a rebranded, extended fork (MPL-2.0 — see the fork note in
README.md) with
KasmVNC-inspired settings, a compact glassy dark UI, and system-audio
streaming (WebRTC Opus primary, WebSocket + WebM/Opus fallback).

## Test it in this Codespace

The stack starts automatically at Codespace creation (see
`.devcontainer/devcontainer.json`). If it is not running, run:

```bash
bash codespace-setup.sh
```

Then open the forwarded port **6080** (it prints the URL at the end of the
setup log, e.g. `https://<codespace>-6080.app.github.dev/xlight.html`),
click **Connect**, and enter the VNC password:

**`xlight12`** — throwaway test credential, VNC truncates to 8 chars.

The remote XFCE desktop plays music (Kevin MacLeod — "Carefree", CC-BY 3.0)
into a PulseAudio null sink; enable **Audio** in the sidebar / Settings to
hear it in the browser. Some controls (WebRTC UDP Transit, WebP, the
dynamic video-mode sliders) are disabled with a "Requires KasmVNC server"
note — they need the KasmVNC server and do not work against a stock VNC
server, so they are shown disabled rather than as dead sliders.

## Layout

- `xlight.html`, `app/`, `core/`, `vendor/`, `po/`, `docs/` — the xLight fork
- `host/` — audio server (`audio-server.py`, port 5712), audio proxy
  (`audio-proxy.sh`, port 5711), PulseAudio setup, systemd unit
- `codespace-setup.sh` — installs + starts the whole test stack
- `run/` — logs, pidfiles, token routes (created by the setup script)
- `music/` — test track (downloaded by the setup script)

## Notes

- No tunl is used here: tunl's HTTP tunnel returns 502 on the websocket
  upgrade, so the Codespace's own forwarded port (which supports
  websockets) is the test route.
- Nothing in this repo touches the author's VPS.
- Music: Kevin MacLeod — "Carefree", CC-BY 3.0 Unported, via Wikimedia
  Commons. Attribution required if published.
