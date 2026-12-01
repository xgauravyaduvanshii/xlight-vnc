/*
 * xLight VNC — remote-system audio in the browser (own code).
 *
 * Two transports (audio-plan.md §2/§5/§6/§7):
 *   1. WebRTC — Opus over SRTP. Signalling is minimal newline-delimited
 *      JSON over the websockify gateway (token=audio-signal) to the host
 *      audio server (host/audio-server.py, port 5712); the gateway
 *      unwraps WS frames to raw TCP, so the server speaks NDJSON, not WS.
 *   2. WebSocket + WebM/Opus via MSE — fallback, see ./audio-mse.js
 *      (host/audio-proxy.sh, port 5711).
 *
 * Audio starts only after a user gesture (autoplay rule, §6.2). One
 * automatic transport retry, then a surfaced error — never a retry loop.
 * xlight_lite.html is NOT supported in v1 (no control bar / settings there).
 *
 * This module never touches core/rfb.js or core/websock.js. It reads its
 * settings through app/webutil.js (the same store UI.initSetting uses),
 * so there is no import cycle with app/ui.js: ui.js calls Audio.init()
 * once at startup and Audio.startIfEnabled()/Audio.stop() on connect /
 * disconnect, and registers a status handler for UI.showStatus.
 */

import * as Log from "../core/util/logging.js";
import * as WebUtil from "./webutil.js";
import { MediaSourcePlayer, isMSESupported } from "./audio-mse.js";

const DEFAULT_STUN = "stun:stun.l.google.com:19302";
const SIGNAL_TIMEOUT_MS = 5000;   // signalling WS connect
const ANSWER_TIMEOUT_MS = 10000;  // server answer
const FIRST_AUDIO_TIMEOUT_MS = 5000; // first audio after ontrack
const FIRST_RTP_TIMEOUT_MS = 10000; // first RTP packet after ontrack
const WS_RETRY_DELAY_MS = 2000;
const STATS_INTERVAL_MS = 10000;
const LOSS_STEP_DOWN = 0.05;      // >5% loss sustained -> one bitrate step down
const BITRATES = [64000, 96000, 128000];

const Audio = {
    // State: 'off' | 'waiting-for-gesture' | 'connecting' | 'on' | 'failed'
    state: "off",
    transport: null, // 'webrtc' | 'websocket' | null
    muted: false,
    volume: 80,
    gestureSeen: false,
    _statusHandler: null,
    _pc: null,
    _signalWs: null,
    _ws: null,
    _mse: null,
    _timers: [],
    _statsTimer: null,
    _wsRetried: false,
    _transportRetried: false,
    _intentionalStop: false,
    _lossWindows: 0,
    _lastStats: null,
    _audioElCache: null,

    // ---------------------------------------------------------------
    // Startup / UI wiring (called once from UI.start, after initSettings)
    // ---------------------------------------------------------------

    init() {
        this._installGestureListeners();
        this._buildSettingsUI();
        this._wireControlBar();
        this._applyVolumeFromSettings();
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && this.state === "on" &&
                this._audioEl() && this._audioEl().paused) {
                this._audioEl().play().catch(() => {
                    // Gesture may be needed again; fall back to waiting.
                    this._setState("waiting-for-gesture");
                    this._status("Audio: click anywhere to resume sound", "warning");
                });
            }
        });
    },

    setStatusHandler(fn) {
        this._statusHandler = fn;
    },

    _status(text, type) {
        if (this._statusHandler) {
            this._statusHandler(text, type || "normal");
        } else {
            Log.Debug("xLight audio: " + text);
        }
    },

    _audioEl() {
        if (!this._audioElCache) {
            this._audioElCache = document.getElementById("xlight_audio");
        }
        return this._audioElCache;
    },

    _installGestureListeners() {
        const mark = () => {
            if (!this.gestureSeen) {
                this.gestureSeen = true;
                if (this.state === "waiting-for-gesture") {
                    this.startIfEnabled();
                }
            }
        };
        // pointerdown fires before the Connect click handler runs, so the
        // Connect click itself counts as the gesture.
        document.addEventListener("pointerdown", mark, { capture: true });
        document.addEventListener("keydown", mark, { capture: true });
        // One-shot click retry (plugin pattern): covers the case where the
        // first gesture happened before audio was armed.
        document.body.addEventListener("click", mark,
                                       { capture: true, once: false });
    },

    _buildSettingsUI() {
        const settingsList = document.querySelector("#noVNC_settings ul");
        if (!settingsList) {
            return; // xlight_lite.html: no settings panel, audio unsupported.
        }
        if (document.getElementById("noVNC_setting_audio_enabled")) {
            return; // Already built.
        }
        const li = document.createElement("li");
        li.innerHTML =
            '<div class="noVNC_expander">Audio</div>' +
            '<div><ul>' +
            '<li><label><input id="noVNC_setting_audio_enabled" ' +
            'type="checkbox" class="toggle"> Enable audio</label></li>' +
            '<li><label for="noVNC_setting_audio_transport">Transport:</label>' +
            '<select id="noVNC_setting_audio_transport">' +
            '<option value="auto">Auto</option>' +
            '<option value="webrtc">WebRTC</option>' +
            '<option value="websocket">WebSocket</option>' +
            '</select></li>' +
            '<li><label for="noVNC_setting_audio_bitrate">Bitrate:</label>' +
            '<select id="noVNC_setting_audio_bitrate">' +
            '<option value="64000">64 kbps</option>' +
            '<option value="96000">96 kbps</option>' +
            '<option value="128000">128 kbps</option>' +
            '</select></li>' +
            '<li><label for="noVNC_setting_audio_volume">Volume:</label>' +
            '<input id="noVNC_setting_audio_volume" type="range" ' +
            'min="0" max="100" value="80"></li>' +
            '<li><label><input id="noVNC_setting_audio_force_turn" ' +
            'type="checkbox" class="toggle"> Force TURN (relay only)</label></li>' +
            '</ul></div>';
        settingsList.appendChild(li);

        // Mirror UI.setupSettingLabels: link labels so disableSetting()
        // can grey them out while connected.
        for (const name of ["audio_enabled", "audio_transport",
                            "audio_bitrate", "audio_volume",
                            "audio_force_turn"]) {
            const ctrl = document.getElementById("noVNC_setting_" + name);
            if (!ctrl) {
                continue;
            }
            const label = ctrl.closest("label") ||
                document.querySelector('label[for="noVNC_setting_' + name + '"]');
            if (label) {
                ctrl.label = label;
            }
        }
        // Apply stored values to the freshly built controls.
        this._syncSettingsControls();
    },

    _syncSettingsControls() {
        const enabled = document.getElementById("noVNC_setting_audio_enabled");
        if (enabled) {
            enabled.checked = !!this._setting("audio_enabled", false);
        }
        const transport = document.getElementById("noVNC_setting_audio_transport");
        if (transport) {
            transport.value = String(this._setting("audio_transport", "auto"));
        }
        const bitrate = document.getElementById("noVNC_setting_audio_bitrate");
        if (bitrate) {
            bitrate.value = String(this._setting("audio_bitrate", 96000));
        }
        const volume = document.getElementById("noVNC_setting_audio_volume");
        if (volume) {
            volume.value = String(this._setting("audio_volume", 80));
        }
        const forceTurn = document.getElementById("noVNC_setting_audio_force_turn");
        if (forceTurn) {
            forceTurn.checked = !!this._setting("audio_force_turn", false);
        }
    },

    _wireControlBar() {
        const btn = document.getElementById("xlight_audio_button");
        if (btn) {
            btn.addEventListener("click", () => this.toggleMute());
        }
        const slider = document.getElementById("xlight_volume");
        if (slider) {
            slider.addEventListener("input", () => {
                this.setVolume(parseInt(slider.value, 10));
            });
        }
        this._updateButton();
    },

    // ---------------------------------------------------------------
    // Settings
    // ---------------------------------------------------------------

    _setting(name, defVal) {
        const val = WebUtil.readSetting(name, defVal);
        return (val === undefined || val === null) ? defVal : val;
    },

    _bitrate() {
        const b = parseInt(this._setting("audio_bitrate", 96000), 10);
        return BITRATES.includes(b) ? b : 96000;
    },

    _applyVolumeFromSettings() {
        const el = this._audioEl();
        this.volume = parseInt(this._setting("audio_volume", 80), 10) || 0;
        this.muted = this._setting("audio_muted", false) === true ||
            this._setting("audio_muted", false) === "true";
        if (el) {
            el.volume = this.volume / 100;
            el.muted = this.muted;
        }
        const slider = document.getElementById("xlight_volume");
        if (slider) {
            slider.value = String(this.volume);
        }
        this._updateButton();
    },

    setVolume(percent) {
        this.volume = Math.max(0, Math.min(100, parseInt(percent, 10) || 0));
        const el = this._audioEl();
        if (el) {
            el.volume = this.volume / 100;
        }
        WebUtil.writeSetting("audio_volume", this.volume);
        const slider = document.getElementById("xlight_volume");
        if (slider && parseInt(slider.value, 10) !== this.volume) {
            slider.value = String(this.volume);
        }
        if (this.volume === 0) {
            this.muted = true;
        } else if (this.muted && this.volume > 0) {
            this.muted = false;
            if (el) {
                el.muted = false;
            }
        }
        WebUtil.writeSetting("audio_muted", this.muted);
        this._updateButton();
    },

    toggleMute() {
        this.muted = !this.muted;
        const el = this._audioEl();
        if (el) {
            el.muted = this.muted;
        }
        WebUtil.writeSetting("audio_muted", this.muted);
        this._updateButton();
        this._status(this.muted ? "Audio: muted"
            : "Audio: unmuted (volume " + this.volume + "%)");
    },

    _updateButton() {
        const btn = document.getElementById("xlight_audio_button");
        if (!btn) {
            return;
        }
        btn.src = this.muted ? "app/images/audio-muted.svg"
            : "app/images/audio.svg";
        btn.title = this.muted ? "Audio muted — click to unmute"
            : "Audio on — click to mute";
        const label = document.getElementById("xlight_audio_status");
        if (label) {
            label.textContent = this._stateLabel();
        }
    },

    _stateLabel() {
        switch (this.state) {
            case "on":
                return "on (" + (this.transport === "webrtc" ? "WebRTC" : "WebSocket") + ")";
            case "connecting":
                return "connecting…";
            case "waiting-for-gesture":
                return "click to enable sound";
            case "failed":
                return "failed";
            default:
                return "off";
        }
    },

    _setState(state) {
        this.state = state;
        this._updateButton();
    },

    // ---------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------

    getState() {
        return this.state;
    },

    getTransport() {
        return this.transport;
    },

    startIfEnabled() {
        if (!this._setting("audio_enabled", false)) {
            this._setState("off");
            return false;
        }
        if (this.state === "on" || this.state === "connecting") {
            return true;
        }
        if (!this.gestureSeen) {
            // Autoconnect (or any start without a prior click): wait for
            // the first gesture instead of failing on autoplay (§6.2).
            this._setState("waiting-for-gesture");
            this._status("Audio: click anywhere to enable sound", "warning");
            return false;
        }
        this._intentionalStop = false;
        this._transportRetried = false;
        this._wsRetried = false;
        this._start();
        return true;
    },

    async _start() {
        this._setState("connecting");
        const wanted = String(this._setting("audio_transport", "auto"));
        const order = wanted === "webrtc" ? ["webrtc", "websocket"]
            : wanted === "websocket" ? ["websocket", "webrtc"]
                : ["webrtc", "websocket"];
        // Auto: prefer WebRTC, fall back to WS. Forced: try the forced one
        // first, then the other one once (§7).
        for (let i = 0; i < order.length; i++) {
            const transport = order[i];
            if (transport === "websocket" && !isMSESupported()) {
                // iOS Safari and friends: no MSE Opus — WebRTC only.
                this._status("Audio: WebSocket fallback not supported " +
                             "in this browser, using WebRTC", "warning");
                continue;
            }
            try {
                if (transport === "webrtc") {
                    await this._startWebRTC();
                } else {
                    await this._startWebSocket();
                }
                this.transport = transport;
                this._setState("on");
                this._applyVolumeFromSettings();
                this._status("Audio: connected (" +
                             (transport === "webrtc" ? "WebRTC" : "WebSocket") +
                             ", Opus " + (this._bitrate() / 1000) + " kbps)");
                if (transport === "webrtc") {
                    this._startStatsWatcher();
                }
                return;
            } catch (err) {
                this._stopTransport();
                if (i === 0) {
                    this._status("Audio: " + transport + " failed (" +
                                 (err && err.message ? err.message : err) +
                                 "), trying " + order[1] + "…", "warning");
                    continue;
                }
                this._setState("failed");
                this._status("Audio failed: " +
                             (err && err.message ? err.message : err), "error");
                return;
            }
        }
        this._setState("failed");
        this._status("Audio failed: no usable transport in this browser", "error");
    },

    stop() {
        this._intentionalStop = true;
        this._stopTransport();
        this._setState("off");
        this.transport = null;
    },

    _stopTransport() {
        for (const t of this._timers) {
            window.clearTimeout(t);
        }
        this._timers = [];
        if (this._statsTimer !== null) {
            window.clearInterval(this._statsTimer);
            this._statsTimer = null;
        }
        if (this._pc) {
            try { this._pc.close(); } catch (err) { /* already closed */ }
            this._pc = null;
        }
        if (this._signalWs) {
            try { this._signalWs.close(); } catch (err) { /* already closed */ }
            this._signalWs = null;
        }
        if (this._ws) {
            try { this._ws.close(); } catch (err) { /* already closed */ }
            this._ws = null;
        }
        if (this._mse) {
            this._mse.close();
            this._mse = null;
        }
        const el = this._audioEl();
        if (el) {
            el.pause();
            el.removeAttribute("src");
            el.srcObject = null;
            el.load();
        }
    },

    _later(ms) {
        return new Promise((resolve) => {
            const t = window.setTimeout(resolve, ms);
            this._timers.push(t);
        });
    },

    // ---------------------------------------------------------------
    // URL helpers — audio rides the same gateway as VNC (websockify
    // token routes, §3.4): `audio` -> :5711, `audio-signal` -> :5712.
    // ---------------------------------------------------------------

    _wsBase() {
        const scheme = window.location.protocol === "https:" ? "wss://" : "ws://";
        const host = this._setting("host", "") || window.location.hostname;
        let port = parseInt(this._setting("port", 0), 10);
        if (!port) {
            port = window.location.port ? parseInt(window.location.port, 10)
                : (window.location.protocol === "https:" ? 443 : 80);
        }
        const path = String(this._setting("path", "websockify") || "websockify")
            .replace(/^\/+/, "");
        return scheme + host + ":" + port + "/" + path;
    },

    _sessionToken() {
        // Same VNC session token the RFB connection uses (the password).
        return String(this._setting("password", "") || "");
    },

    // websockify kills TEXT frames ("Unsupported: Text frames are not
    // supported", close 1003) — everything the browser sends through
    // the gateway must be a BINARY frame, so JSON is sent UTF-8 encoded.
    _sendJson(ws, obj) {
        // Newline-delimited JSON: the signalling server reads raw TCP
        // lines through the websockify gateway (see host/audio-server.py).
        ws.send(new TextEncoder().encode(JSON.stringify(obj) + "\n"));
    },

    // ---------------------------------------------------------------
    // WebRTC path (§5)
    // ---------------------------------------------------------------

    _startWebRTC() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (msg) => {
                if (!settled) {
                    settled = true;
                    reject(new Error(msg));
                }
            };
            const done = () => {
                if (!settled) {
                    settled = true;
                    resolve();
                }
            };

            const signalUrl = this._wsBase() + "?token=audio-signal";
            let ws;
            try {
                ws = new WebSocket(signalUrl);
            } catch (err) {
                fail("signalling socket failed: " + err.message);
                return;
            }
            this._signalWs = ws;
            const connectTimer = window.setTimeout(() => {
                fail("signalling connect timed out (" +
                     (SIGNAL_TIMEOUT_MS / 1000) + "s)");
                try { ws.close(); } catch (err) { /* ignore */ }
            }, SIGNAL_TIMEOUT_MS);
            this._timers.push(connectTimer);

            let pc = null;
            let answerTimer = null;

            ws.onopen = () => {
                window.clearTimeout(connectTimer);
                this._sendJson(ws, {
                    type: "hello",
                    token: this._sessionToken(),
                    want: "audio",
                    bitrate: this._bitrate(),
                });
            };

            // Signalling is newline-delimited JSON over the gateway's
            // raw TCP stream (websockify unwraps WS frames); a line may
            // split or coalesce across frames, so buffer and split on "\n".
            this._signalBuf = "";
            ws.onmessage = async (event) => {
                let text = event.data;
                if (text instanceof ArrayBuffer) {
                    text = new TextDecoder().decode(text);
                } else if (typeof Blob !== "undefined" && text instanceof Blob) {
                    text = await text.text();
                }
                this._signalBuf += text;
                let nl;
                while ((nl = this._signalBuf.indexOf("\n")) !== -1) {
                    const line = this._signalBuf.slice(0, nl).trim();
                    this._signalBuf = this._signalBuf.slice(nl + 1);
                    if (!line) {
                        continue;
                    }
                    let msg;
                    try {
                        msg = JSON.parse(line);
                    } catch (err) {
                        fail("bad signalling message");
                        return;
                    }
                    if (msg.type === "error") {
                        fail(msg.message || ("signalling error: " + msg.code));
                        try { ws.close(); } catch (err) { /* ignore */ }
                        return;
                    }
                    if (msg.type === "hello-ok") {
                        const iceServers = (msg.iceServers && msg.iceServers.length)
                            ? msg.iceServers
                            : [{ urls: DEFAULT_STUN }];
                        const forceTurn = !!this._setting("audio_force_turn", false);
                        pc = new RTCPeerConnection({
                            iceServers,
                            iceTransportPolicy: forceTurn ? "relay" : "all",
                        });
                        this._pc = pc;
                        pc.onicecandidate = (e) => {
                            this._sendJson(ws, {
                                type: "ice",
                                candidate: e.candidate ? e.candidate.candidate : null,
                            });
                        };
                        pc.ontrack = (e) => {
                            const el = this._audioEl();
                            if (!el) {
                                fail("no audio element");
                                return;
                            }
                            el.srcObject = e.streams[0];
                            // play() resolving does NOT prove audio is
                            // flowing: a MediaStream element starts
                            // "playing" even with zero RTP, so resolving
                            // here would report "on (WebRTC)" over
                            // silence and never trigger the WebSocket
                            // fallback. Resolve only when real RTP
                            // arrives (watcher below).
                            el.play().catch((err) => {
                                if (err && err.name === "NotAllowedError") {
                                // Gesture lost (e.g. reconnect): wait for one.
                                    this._setState("waiting-for-gesture");
                                    this._status("Audio: click anywhere to enable sound",
                                                 "warning");
                                    done();
                                } else {
                                    fail("audio play failed: " + err.message);
                                }
                            });
                        // First-RTP watcher: poll getStats() until an
                        // inbound-rtp audio report shows received
                        // bytes/packets. No RTP within the timeout
                        // means the WebRTC path is silent (ICE never
                        // connected) — fail so the transport loop
                        // falls back to WebSocket.
                            const rtpDeadline = Date.now() + FIRST_RTP_TIMEOUT_MS;
                            const rtpTimer = window.setInterval(async () => {
                                if (settled) {
                                    window.clearInterval(rtpTimer);
                                    return;
                                }
                                let stats = null;
                                try {
                                    stats = await pc.getStats();
                                } catch (err) {
                                    return;
                                }
                                let gotRtp = false;
                                stats.forEach((report) => {
                                    if (report.type === "inbound-rtp" &&
                                        report.kind === "audio" &&
                                        ((report.bytesReceived || 0) > 0 ||
                                         (report.packetsReceived || 0) > 0)) {
                                        gotRtp = true;
                                    }
                                });
                                if (gotRtp) {
                                    window.clearInterval(rtpTimer);
                                    done();
                                    return;
                                }
                                if (Date.now() >= rtpDeadline) {
                                    window.clearInterval(rtpTimer);
                                    fail("no audio within 10s of ontrack (no RTP received)");
                                }
                            }, 500);
                            this._timers.push(rtpTimer);
                        // First-audio timeout: ontrack fired but nothing plays.
                            const t = window.setTimeout(() => {
                                if (el.paused && !settled) {
                                    fail("no audio within " +
                                     (FIRST_AUDIO_TIMEOUT_MS / 1000) + "s of ontrack");
                                }
                            }, FIRST_AUDIO_TIMEOUT_MS);
                            this._timers.push(t);
                        };
                        pc.addTransceiver("audio", { direction: "recvonly" });
                        let offer;
                        try {
                            offer = await pc.createOffer();
                        } catch (err) {
                            fail("createOffer failed: " + err.message);
                            return;
                        }
                        await pc.setLocalDescription(offer);
                        this._sendJson(ws, { type: "offer", sdp: offer.sdp });
                        answerTimer = window.setTimeout(() => {
                            fail("server answer timed out (" +
                             (ANSWER_TIMEOUT_MS / 1000) + "s)");
                        }, ANSWER_TIMEOUT_MS);
                        this._timers.push(answerTimer);
                        continue;
                    }
                    if (msg.type === "answer") {
                        if (answerTimer !== null) {
                            window.clearTimeout(answerTimer);
                        }
                        if (!pc) {
                            fail("answer before peer connection");
                            return;
                        }
                        try {
                            await pc.setRemoteDescription({
                                type: "answer",
                                sdp: this._mungeAnswerSdp(msg.sdp),
                            });
                        } catch (err) {
                            fail("setRemoteDescription failed: " + err.message);
                        }
                        continue;
                    }
                    if (msg.type === "ice") {
                        if (!pc || msg.candidate === undefined) {
                            return;
                        }
                        if (msg.candidate === null) {
                            return; // end-of-candidates
                        }
                        try {
                            await pc.addIceCandidate({ candidate: msg.candidate });
                        } catch (err) {
                        // A single bad candidate must not kill the session.
                            Log.Warn("xLight audio: bad ICE candidate", err);
                        }
                    }
                } // end while: next NDJSON line
            };

            ws.onerror = () => {
                fail("signalling socket error");
            };
            ws.onclose = () => {
                if (!settled && this.state === "connecting") {
                    fail("signalling socket closed");
                }
            };
        });
    },

    // Ask the sender for music-grade Opus: FEC on, stereo, and the
    // user-chosen bitrate cap (§4). SDP fmtp for Opus PT 111.
    _mungeAnswerSdp(sdp) {
        const bitrate = this._bitrate();
        return sdp.split("\r\n").map((line) => {
            if (line.startsWith("a=fmtp:111 ")) {
                return "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;" +
                    "sprop-stereo=1;maxaveragebitrate=" + bitrate;
            }
            return line;
        }).join("\r\n");
    },

    // Adaptive bitrate (§4): sustained >5% loss -> step down one notch
    // and renegotiate maxaveragebitrate; step back up only after 60s clean.
    _startStatsWatcher() {
        let cleanSeconds = 0;
        this._statsTimer = window.setInterval(async () => {
            const pc = this._pc;
            if (!pc || this.state !== "on") {
                return;
            }
            let stats;
            try {
                stats = await pc.getStats();
            } catch (err) {
                return;
            }
            let inbound = null;
            stats.forEach((report) => {
                if (report.type === "inbound-rtp" && report.kind === "audio") {
                    inbound = report;
                }
            });
            if (!inbound || !inbound.packetsReceived) {
                return;
            }
            const loss = inbound.packetsLost / inbound.packetsReceived;
            this._lastStats = {
                packetsLost: inbound.packetsLost,
                packetsReceived: inbound.packetsReceived,
                jitterBufferDelay: inbound.jitterBufferDelay,
                jitterBufferEmittedCount: inbound.jitterBufferEmittedCount,
            };
            if (loss > LOSS_STEP_DOWN) {
                this._lossWindows += 1;
                cleanSeconds = 0;
                if (this._lossWindows >= 2) {
                    this._lossWindows = 0;
                    this._stepBitrateDown();
                }
            } else {
                this._lossWindows = 0;
                cleanSeconds += STATS_INTERVAL_MS / 1000;
                if (cleanSeconds >= 60) {
                    cleanSeconds = 0;
                    this._stepBitrateUp();
                }
            }
        }, STATS_INTERVAL_MS);
    },

    _stepBitrateDown() {
        const current = this._bitrate();
        const idx = BITRATES.indexOf(current);
        if (idx <= 0) {
            return; // Already at the 64k floor; never adapt below it.
        }
        this._applyBitrate(BITRATES[idx - 1], "loss");
    },

    _stepBitrateUp() {
        const current = this._bitrate();
        const idx = BITRATES.indexOf(current);
        if (idx < 0 || idx >= BITRATES.length - 1) {
            return;
        }
        this._applyBitrate(BITRATES[idx + 1], "recovery");
    },

    async _applyBitrate(bitrate, reason) {
        WebUtil.writeSetting("audio_bitrate", bitrate);
        const bitrateCtrl = document.getElementById("noVNC_setting_audio_bitrate");
        if (bitrateCtrl) {
            bitrateCtrl.value = String(bitrate);
        }
        const pc = this._pc;
        if (!pc) {
            return;
        }
        try {
            const offer = await pc.createOffer();
            offer.sdp = this._mungeAnswerSdp(offer.sdp);
            await pc.setLocalDescription(offer);
            if (this._signalWs && this._signalWs.readyState === WebSocket.OPEN) {
                this._sendJson(this._signalWs, {
                    type: "offer", sdp: offer.sdp,
                });
            }
            this._status("Audio: bitrate " +
                         (reason === "loss" ? "reduced" : "restored") +
                         " to " + (bitrate / 1000) + " kbps", "warning");
        } catch (err) {
            Log.Warn("xLight audio: bitrate renegotiation failed", err);
        }
    },

    // ---------------------------------------------------------------
    // WebSocket / MSE fallback path (§6.1, audio-mse.js)
    // ---------------------------------------------------------------

    _startWebSocket() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (msg) => {
                if (!settled) {
                    settled = true;
                    reject(new Error(msg));
                }
            };
            const done = () => {
                if (!settled) {
                    settled = true;
                    resolve();
                }
            };

            const el = this._audioEl();
            if (!el) {
                fail("no audio element");
                return;
            }
            const wsUrl = this._wsBase() + "?token=audio";
            let ws;
            try {
                ws = new WebSocket(wsUrl);
            } catch (err) {
                fail("audio socket failed: " + err.message);
                return;
            }
            ws.binaryType = "arraybuffer";
            this._ws = ws;

            const player = new MediaSourcePlayer(el);
            player.onError = err => fail("MSE error: " + (err && err.message ? err.message : err));
            this._mse = player;
            player.attach();

            const connectTimer = window.setTimeout(() => {
                fail("audio socket connect timed out (" +
                     (SIGNAL_TIMEOUT_MS / 1000) + "s)");
                try { ws.close(); } catch (err) { /* ignore */ }
            }, SIGNAL_TIMEOUT_MS);
            this._timers.push(connectTimer);

            ws.onopen = () => {
                window.clearTimeout(connectTimer);
                // Handshake (text, before binary frames): codec, bitrate,
                // sample rate. The gateway already authenticated the token.
                ws.send(new TextEncoder().encode(
                    "CD:opus\nBR:" + this._bitrate() + "\nSR:48000\n\n"));
            };

            ws.onmessage = (event) => {
                if (typeof event.data === "string") {
                    if (event.data === "READY") {
                        player.play().then(done).catch((err) => {
                            if (err && err.name === "NotAllowedError") {
                                this._setState("waiting-for-gesture");
                                this._status("Audio: click anywhere to enable sound",
                                             "warning");
                                done();
                            } else {
                                fail("audio play failed: " + err.message);
                            }
                        });
                    } else if (event.data.startsWith("ERR:")) {
                        fail(event.data.slice(4));
                    }
                    return;
                }
                player.feed(event.data);
                // First chunk arrived: start playback (some proxies send
                // no READY text — the first binary frame is the signal).
                if (!settled) {
                    player.play().then(done).catch((err) => {
                        if (err && err.name === "NotAllowedError") {
                            this._setState("waiting-for-gesture");
                            this._status("Audio: click anywhere to enable sound",
                                         "warning");
                            done();
                        } else {
                            fail("audio play failed: " + err.message);
                        }
                    });
                }
            };

            ws.onerror = () => {
                if (!settled) {
                    fail("audio socket error");
                }
            };

            ws.onclose = () => {
                if (this._intentionalStop) {
                    return;
                }
                if (!settled) {
                    fail("audio socket closed before start");
                    return;
                }
                if (this.state === "on" && !this._wsRetried) {
                    // Audio WS dropped while VNC stays up: retry once
                    // after 2s with a fresh MSE instance (§7).
                    this._wsRetried = true;
                    this._status("Audio: connection lost, retrying…", "warning");
                    window.setTimeout(() => {
                        if (this._intentionalStop || this.state !== "on") {
                            return;
                        }
                        this._stopTransport();
                        this._startWebSocket().then(() => {
                            this._setState("on");
                        }).catch((err) => {
                            this._setState("failed");
                            this._status("Audio failed: " + err.message, "error");
                        });
                    }, WS_RETRY_DELAY_MS);
                }
            };
        });
    },
};

export default Audio;
