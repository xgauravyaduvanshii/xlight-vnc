# xLight VNC — host audio

Remote-system audio for the browser client (`noVNC/app/audio.js`).
Two transports, both Opus 48 kHz stereo, 20 ms frames, VBR, 96 kbps
default (user-selectable 64/96/128 kbps), `application='audio'`
(music, NOT voip), in-band FEC on, DTX off (audio-plan.md §4).

Everything binds to **127.0.0.1 only**. The gateway / websockify is the
only entry point; the raw audio ports are never public.

## Components

| File | What it is | Port |
|---|---|---|
| `audio-server.py` | WebRTC peer (aiortc) + NDJSON signalling over raw TCP (§5) | 5712 |
| `audio-proxy.sh` | WebSocket/MSE fallback: live WebM/Opus stream | 5711 |
| `pulse-setup.sh` | Null sink `xlight_out` + default sink + capture self-test | — |
| `xlight-audio.service` | Reference systemd user unit (audio-server only) | — |

Python deps live in `host/.venv` (aiortc 1.17.0, av 19.0.2,
aiohttp 3.14.5 — installed 30 Nov 2026; system Python has none of
them). Recreate with:
`python3 -m venv host/.venv && host/.venv/bin/pip install aiortc av aiohttp`

## Encoder used on this VM

**ffmpeg** — GStreamer (`gst-launch-1.0`) is NOT installed on this VM,
so `audio-proxy.sh` auto-selects its ffmpeg WebM fallback
(`libopus`, `-cluster_time_limit 50` = 50 ms clusters) and prints
`using encoder: ffmpeg (gstreamer not installed ...)` at startup.
On a host with `gstreamer1.0-tools` + base/good/bad plugins installed,
the same script uses the GStreamer pipeline instead
(`opusenc audio-type=audio ... webmmux streamable=true
min-cluster-duration=50000000`). No code change needed.

## Serving / routing (websockify token routes)

One websockify instance serves the client files and routes two extra
tokens, exactly like the plugin's `token.cfg` (plan §3.4). Both tokens
must require **the same credential as the VNC token** — an audio socket
anyone can open is a listening bug.

```
vnc:           127.0.0.1:5900   (existing)
audio:         127.0.0.1:5711   (WS fallback proxy)
audio-signal:  127.0.0.1:5712   (WebRTC signalling, NDJSON over raw TCP via the gateway)
```

If xLight does not use websockify, the xLight gateway must add the
equivalent routes. The client builds the URLs from the page's own
host/port/path settings: `<ws|wss>://<host>:<port>/<path>?token=audio`
and `...?token=audio-signal`. The WebRTC `hello` message additionally
carries the VNC session token; `audio-server.py` rejects a bad token
by sending `{"type":"error","code":"bad-token"}` and closing the socket.

## Starting (by hand — the test stack does not use systemd units)

```sh
# 1. Audio plumbing (desktop user, not root). Needs PulseAudio/PipeWire.
./pulse-setup.sh            # creates null sink xlight_out, default sink,
                            # capture self-test on xlight_out.monitor

# 2. WebRTC audio server (NDJSON signalling + peer on :5712).
#    Signalling is newline-delimited JSON over raw TCP, NOT WebSocket:
#    websockify unwraps WS frames to raw TCP, so a WS server behind it
#    can never complete a handshake (verified 30 Nov 2026: aiohttp
#    answered 400 to raw JSON bytes). The browser sends binary JSON
#    lines through the gateway; `curl http://127.0.0.1:5712/` still
#    answers the health line.
#    --monitor is a PARAMETER: pass the real monitor source; never
#    hard-code it. Token = same VNC session token.
XLIGHT_AUDIO_TOKEN='<same VNC session token>' \
  ./host/.venv/bin/python host/audio-server.py \
    --monitor xlight_out.monitor --port 5712

# 3. WS fallback proxy (live WebM/Opus on :5711).
./host/audio-proxy.sh --monitor xlight_out.monitor --port 5711

# Test mode without PulseAudio (sine wave instead of a monitor source):
XLIGHT_AUDIO_TOKEN=test \
  ./host/.venv/bin/python host/audio-server.py \
    --pcm-command "ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000 -ac 2 -f s16le -" \
    --port 5712
XLIGHT_TEST_SINE=1 ./host/audio-proxy.sh --port 5711
```

Options: `audio-server.py --bitrate 64000|96000|128000`
(default 96000; the client can also send `bitrate` in `hello`),
`--stun stun:stun.l.google.com:19302` (default),
`--turn-url/--turn-user/--turn-pass`, `--force-turn`
(relay-only, matches the client's `audio_force_turn` setting).

## Client settings (xlight.html Settings → Audio)

`audio_enabled` (default false, opt-in in v1), `audio_transport`
(auto/WebRTC/WebSocket, default auto), `audio_bitrate` (64/96/128,
default 96000), `audio_volume` (default 80), `audio_force_turn`
(default false). Mute button + volume slider sit in the control bar
next to Clipboard. Audio starts only after a user click (autoplay
gate); on autoconnect it waits in `waiting-for-gesture` until the
first click. One automatic transport retry, then a surfaced error.

**Not supported in v1:** `xlight_lite.html`. No changes were made to
`core/rfb.js`, `core/websock.js`, or `app/webutil.js`.

## Notes / known limits

- aiortc hard-codes Opus `application='voip'`; `audio-server.py`
  monkey-patches `aiortc.codecs.opus.OpusEncoder.reset()` to use
  `application='audio'` + in-band FEC + the session bitrate (logged
  at startup). If aiortc changes its encoder internals, revisit.
- The WS proxy reads the client's text handshake (`CD:/BR:/SR:` lines)
  from the socket before streaming; the first WebM bytes are the
  playback-start signal (no `READY` text frame is sent over raw TCP).
- The client adapts WebRTC bitrate down one step on sustained >5%
  packet loss (re-negotiating `maxaveragebitrate`), back up after
  60 s clean; never below 64 kbps stereo.
- No lip-sync guarantee in v1 (plan §8): audio and RFB video have
  independent clocks. WS path stays at the live edge (resync if
  drift > 1 s).

## Share over the internet with tunl (`tunl-server.mjs`)

The sidebar **Share (tunl)** panel gives the VNC screen a public
`https://....tunl.cloud` link. The browser cannot start a tunnel by
itself, so a small companion service runs on the same host (plain
Node, no framework) and the panel talks to it:

| File | What it is | Port |
|---|---|---|
| `tunl-server.mjs` | tunl companion service (Node 20+) | 6081 |
| `package.json` | Service deps: `@urmatetech/tunl-sdk` (+ CLI) | — |

```sh
cd host
npm i                     # installs @urmatetech/tunl-sdk
node tunl-server.mjs      # listens on 127.0.0.1:6081
```

Environment: `XLIGHT_TUNL_PORT` (default 6081), `XLIGHT_VNC_PORT`
(the port to share, default 6080), `XLIGHT_TUNL_HOST` (default
127.0.0.1 — set to 0.0.0.0 only if browsers on other machines must
reach the service directly).

Endpoints (all JSON, CORS open — the UI is served from the
websockify origin on another port):

| Endpoint | What it does |
|---|---|
| `GET /api/tunl/health` | `{ok:true}` |
| `GET /api/tunl/status` | `{loggedIn, name, email, running, publicUrl, tunnelId}` |
| `POST /api/tunl/login` | Starts a device-code login; returns `{verificationUri, verificationUriComplete, userCode}` (code grouped `XXXX-XXXX`) |
| `GET /api/tunl/login/status` | `{pending, done, email, error}` while the user approves the code |
| `POST /api/tunl/start` | Starts the tunnel for the VNC port; `401 {error:"login_required"}` when no login exists |
| `POST /api/tunl/stop` | Stops the running tunnel |

Login behaviour: if the host already has a tunl login saved
(`~/.urmate-tunnel/config.json`, written by the tunl CLI), the
service never asks again — status shows the account name and email
directly. Otherwise the login endpoint mints a device code, polls
in the background, and saves the token with the tunl CLI's own
config handling when the user approves it at urmate.tech. Tokens
are never returned by any endpoint and never logged. The SDK keeps
its working files (including a `.env.local` it writes) under
`~/.cache/xlight-tunl`, never in the repo; `.env.local` is
git-ignored.
