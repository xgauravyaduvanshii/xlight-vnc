/*
 * xLight VNC: Kasm-style client features, re-implemented from the
 * behaviour spec in ~/workspace/xlight-vnc/kasm-study.md (sections 4-5)
 * against upstream. No KasmVNC code was copied.
 * Copyright (C) 2026 The xLight authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * Honest-fallback policy (spec section 5): controls that need a
 * KasmVNC server stay visible but disabled with a "Requires KasmVNC
 * server" note, and no Kasm pseudo-encoding is ever sent to a stock
 * server expecting an effect. Only standard RFB / client-side
 * behaviour is live against TigerVNC / x11vnc.
 */

import * as Log from '../core/util/logging.js';
import _ from './localization.js';
import { browserAsyncClipboardSupport } from '../core/util/browser.js';

export const XLIGHT_SERVER_NOTE = "Requires KasmVNC server";

// Stream Quality presets (spec section 4.2, Q2; section 3.3).
// Source: the *verified* upstream/Kasm code defaults are quality 6,
// compression 2, frame rate 30 (the Medium values). The per-preset
// numbers inside the fork's updateQuality() were NOT in the excerpts
// the study could read, and the Kasm docs disagree on Medium's frame
// rate (60 fps vs a 24 fps cap), so these presets are bundles of
// STANDARD parameters only (Tight quality 0-9, Tight compression 0-9,
// client-side frame-rate pacing, local scaling mode) — they do NOT
// claim any server-side video-mode effect. Lossless here means the
// highest Tight quality; true lossless (QOI) needs a KasmVNC server.
export const XLIGHT_PRESETS = {
    // value: { quality, compression, framerate, resize }
    0: { quality: 9, compression: 9, framerate: 10, resize: 'off' },    // Static
    1: { quality: 3, compression: 2, framerate: 15, resize: 'scale' },  // Low
    2: { quality: 6, compression: 2, framerate: 30, resize: 'scale' },  // Medium (default; matches verified code defaults)
    3: { quality: 8, compression: 4, framerate: 30, resize: 'scale' },  // High
    4: { quality: 9, compression: 6, framerate: 60, resize: 'scale' },  // Extreme
    5: { quality: 9, compression: 0, framerate: 30, resize: 'off' },    // Lossless (highest Tight quality only)
    // 10 = Custom: the preset switch changes nothing.
};

// Settings that are server-dependent: shown disabled with a note.
// (spec section 5; map rows M8, M9, Q4-Q6, Q8-Q15)
export const XLIGHT_SERVER_ONLY_SETTINGS = [
    'enable_webrtc', 'enable_webp', 'dynamic_quality_min',
    'dynamic_quality_max', 'treat_lossless', 'jpeg_video_quality',
    'webp_video_quality', 'video_area', 'video_time',
    'video_out_time', 'video_scaling', 'max_video_resolution_x',
    'max_video_resolution_y',
];

let _reconnectAttempts = 0;
let _statsTimer = null;
let _statsEl = null;

function _el(id) { return document.getElementById(id); }

function _setNote(id, text) {
    const el = _el(id);
    if (el) { el.textContent = text; }
}

// Apply one preset bundle to the live settings + RFB object.
// Returns true if a preset was applied, false for Custom/unknown.
function applyPreset(UI, value) {
    const preset = XLIGHT_PRESETS[value];
    if (!preset) { return false; }  // Custom (10) or unknown: leave as-is
    // Write through the normal settings mechanism so the values persist.
    for (const [name, val] of [
        ['quality', preset.quality],
        ['compression', preset.compression],
        ['framerate', preset.framerate],
        ['resize', preset.resize],
    ]) {
        const ctrl = _el('noVNC_setting_' + name);
        if (ctrl) {
            if (ctrl.type === 'checkbox') { ctrl.checked = val; } else { ctrl.value = val; }
        }
        // Persist via the UI's own save path (reads the control).
        if (typeof UI.saveSetting === 'function') { UI.saveSetting(name); }
    }
    if (UI.rfb) {
        UI.rfb.qualityLevel = preset.quality;
        UI.rfb.compressionLevel = preset.compression;
        UI.rfb.frameRate = preset.framerate;
        UI.rfb.scaleViewport = preset.resize === 'scale';
        UI.rfb.resizeSession = preset.resize === 'remote';
    }
    if (typeof UI.applyResizeMode === 'function') { UI.applyResizeMode(); }
    Log.Info("xLight: applied stream quality preset " + value +
             " (quality " + preset.quality + ", compression " +
             preset.compression + ", framerate " + preset.framerate +
             ", resize " + preset.resize + ")");
    return true;
}

export const XLightFeatures = {

    // Called once from UI.start(), after the stock handlers are wired.
    init(UI) {
        // Documented panel shortcuts (spec M15; the fork's exact key
        // combination was not verifiable from the study excerpts, so
        // this build documents and uses Ctrl+Shift+1/2/3):
        //   Ctrl+Shift+1 = toggle control panel
        //   Ctrl+Shift+2 = game pointer mode (disabled: needs KasmVNC server)
        //   Ctrl+Shift+3 = toggle pointer lock
        document.addEventListener('keydown', (e) => {
            if (!UI.getSetting('toggle_control_panel')) { return; }
            if (!(e.ctrlKey && e.shiftKey)) { return; }
            if (e.key === '1') {
                e.preventDefault();
                UI.toggleControlbar();
            } else if (e.key === '2') {
                e.preventDefault();
                UI.showStatus(_("Game pointer mode requires a KasmVNC server"),
                              'warning');
            } else if (e.key === '3') {
                e.preventDefault();
                XLightFeatures.togglePointerLock(UI);
            }
        });

        const lockBtn = _el('noVNC_setting_pointer_lock_button');
        if (lockBtn) {
            lockBtn.addEventListener('click',
                                     () => XLightFeatures.togglePointerLock(UI));
        }

        XLightFeatures.updateThreadingNote();
        XLightFeatures.updateClipboardSeamless(UI);
    },

    // Push the xLight settings into a freshly created RFB object.
    // Called from UI.connect() after the stock assignments.
    applyToRFB(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.preferLocalCursor = !!UI.getSetting('prefer_local_cursor');
        UI.rfb.translateShortcuts = !!UI.getSetting('translate_shortcuts');
        UI.rfb.enableIME = !!UI.getSetting('enable_ime');
        UI.rfb.antiAliasing = parseInt(UI.getSetting('anti_aliasing'), 10) || 0;
        UI.rfb.frameRate = parseInt(UI.getSetting('framerate'), 10) || 0;
        UI.rfb.threading = !!UI.getSetting('enable_threading');
        // Wire the IME hidden input (the existing #noVNC_keyboardinput
        // textarea) into the keyboard handler.
        if (typeof UI.rfb.setIMEInput === 'function') {
            UI.rfb.setIMEInput(_el('noVNC_keyboardinput'));
        }
        // NOTE: the reconnect-attempt counter is NOT reset here —
        // connect() also runs for reconnect attempts. It is reset in
        // UI.connectFinished() (successful connect) instead.
    },

    // --- Stream quality preset (Q2) -------------------------------------
    updateVideoQuality(UI) {
        const value = parseInt(UI.getSetting('video_quality'), 10);
        if (value === 10) { return; }  // Custom: user drives the sliders
        applyPreset(UI, value);
        // Refresh the individual controls so the panel shows the bundle.
        for (const name of ['quality', 'compression', 'framerate', 'resize']) {
            UI.updateSetting(name);
        }
    },

    // --- Frame rate: client-side request pacing only (Q7) ----------------
    updateFrameRate(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.frameRate = parseInt(UI.getSetting('framerate'), 10) || 0;
    },

    // --- Anti-aliasing: client canvas smoothing (Q3) ----------------------
    updateAntiAliasing(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.antiAliasing = parseInt(UI.getSetting('anti_aliasing'), 10) || 0;
    },

    // --- Prefer local cursor (M6) -----------------------------------------
    updatePreferLocalCursor(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.preferLocalCursor = !!UI.getSetting('prefer_local_cursor');
    },

    // --- Translate keyboard shortcuts (M7) --------------------------------
    updateTranslateShortcuts(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.translateShortcuts = !!UI.getSetting('translate_shortcuts');
    },

    // --- IME input mode (M13) ---------------------------------------------
    updateIME(UI) {
        if (!UI.rfb) { return; }
        UI.rfb.enableIME = !!UI.getSetting('enable_ime');
    },

    // --- Threaded decoding (M11) ------------------------------------------
    // Full worker-ised decoding of every decoder is out of scope for
    // this change; what is implemented here is the honest deployment
    // gate: SharedArrayBuffer only exists under cross-origin isolation
    // (COOP/COEP). Without it the toggle degrades to single-threaded
    // with a visible note instead of silently doing nothing.
    updateThreadingNote() {
        const ok = (typeof SharedArrayBuffer !== 'undefined') &&
                   !!window.crossOriginIsolated;
        const note = ok
            ? "Threaded decoding available (SharedArrayBuffer enabled)."
            : "SharedArrayBuffer unavailable (page is not cross-origin " +
              "isolated: COOP/COEP headers required) — decoding " +
              "single-threaded.";
        _setNote('noVNC_setting_threading_note', note);
        return ok;
    },

    updateThreading(UI) {
        if (UI.rfb) { UI.rfb.threading = !!UI.getSetting('enable_threading'); }
        XLightFeatures.updateThreadingNote();
    },

    // --- Pointer lock (M12): lock only; relative/game mode disabled -------
    togglePointerLock(UI) {
        if (!UI.rfb) { return; }
        const canvas = document.querySelector('#noVNC_container canvas');
        if (!canvas) { return; }
        if (document.pointerLockElement === canvas) {
            document.exitPointerLock();
        } else {
            const p = canvas.requestPointerLock();
            if (p && typeof p.catch === 'function') {
                p.catch((err) => {
                    Log.Warn("Pointer lock failed: " + err);
                    UI.showStatus(_("Pointer lock was denied by the browser"),
                                  'warning');
                });
            }
        }
    },

    // --- Performance stats: LOCAL FPS / dropped frames only (M10) ---------
    // Bottleneck (network/CPU/latency) rows are labelled unavailable:
    // they come from a KasmVNC server message that stock servers never send.
    updatePerfStats(UI) {
        const on = !!UI.getSetting('enable_perf_stats');
        if (on && !_statsEl) {
            _statsEl = document.createElement('div');
            _statsEl.id = 'noVNC_xlight_stats';
            _statsEl.style.cssText =
                'position:fixed;top:8px;left:8px;z-index:1000;' +
                'background:rgba(0,0,0,0.7);color:#fff;' +
                'font:12px monospace;padding:6px 8px;border-radius:4px;' +
                'pointer-events:none;white-space:pre;';
            document.body.appendChild(_statsEl);
        }
        if (_statsEl) { _statsEl.style.display = on ? '' : 'none'; }
        if (_statsTimer) { clearInterval(_statsTimer); _statsTimer = null; }
        if (!on) { return; }
        const tick = () => {
            if (!UI.rfb || !_statsEl) { return; }
            const fps = UI.rfb.statsFps;
            const dropped = UI.rfb.statsDroppedFps;
            _statsEl.textContent =
                "FPS (local): " + fps + "\n" +
                "Dropped frames (local): " + dropped + "\n" +
                "Network/CPU bottleneck: unavailable — requires KasmVNC server";
        };
        tick();
        _statsTimer = setInterval(tick, 1000);
    },

    // --- Virtual keyboard control panel (M14) ------------------------------
    // Reuses upstream's extra-keys panel (Ctrl/Alt/Win/Tab/Esc/
    // Ctrl+Alt+Del): the setting shows/hides that floating panel.
    updateVirtualKeyboardPanel(UI) {
        if (!UI.rfb) { return; }
        if (UI.getSetting('virtual_keyboard_visible')) {
            UI.openExtraKeys();
        } else {
            UI.closeExtraKeys();
        }
    },

    // --- Clipboard: text-only up/down + seamless (M3/M4/M5) ---------------
    // Text goes over the standard ClientCutText / ServerCutText path
    // that upstream already implements. Seamless (background sync via
    // the Clipboard API) is Chromium-only in practice and needs the
    // permission; if it is denied/unsupported we fall back to the
    // manual clipboard panel and say so. Binary/HTML/images are NOT
    // sent: they need the extended-clipboard pseudo-encoding and a
    // server that speaks it.
    updateClipboardSeamless(UI) {
        const on = !!UI.getSetting('clipboard_seamless');
        const up = !!UI.getSetting('clipboard_up');
        const down = !!UI.getSetting('clipboard_down');
        if (!on) {
            _setNote('noVNC_setting_clipboard_note',
                     "Seamless clipboard off — use the Clipboard panel. " +
                     "Text only; images/HTML need a KasmVNC server.");
            return;
        }
        browserAsyncClipboardSupport().then((support) => {
            if (support === 'available') {
                _setNote('noVNC_setting_clipboard_note',
                         "Seamless clipboard on (text only). " +
                         "Up: " + (up ? "on" : "off") +
                         ", Down: " + (down ? "on" : "off") + ".");
                // Upstream's AsyncClipboard already syncs on focus when
                // available; the manual panel stays usable as well.
            } else {
                _setNote('noVNC_setting_clipboard_note',
                         "Seamless clipboard unavailable (" + support +
                         ") — using the manual Clipboard panel instead " +
                         "(text only).");
            }
        }).catch(() => {
            _setNote('noVNC_setting_clipboard_note',
                     "Seamless clipboard unavailable — using the manual " +
                     "Clipboard panel instead (text only).");
        });
    },

    // --- Reconnect retries (A6): NEW counter; upstream has none -----------
    // Returns true if a reconnect was scheduled, false if we gave up
    // (caller then shows the login screen).
    scheduleReconnect(UI) {
        const maxRetries = parseInt(UI.getSetting('reconnect_retries'), 10);
        const limit = Number.isInteger(maxRetries) ? maxRetries : 5;
        if (_reconnectAttempts >= limit) {
            UI.showStatus(_("Gave up after ") + limit +
                          _(" reconnect attempts"), 'error');
            UI.updateVisualState('disconnected');
            UI.openControlbar();
            UI.openConnectPanel();
            return false;
        }
        _reconnectAttempts += 1;
        UI.updateVisualState('reconnecting');
        const delay = parseInt(UI.getSetting('reconnect_delay'), 10) || 5000;
        UI.reconnectCallback = setTimeout(UI.reconnect, delay);
        Log.Info("xLight: reconnect attempt " + _reconnectAttempts +
                 " of " + limit + " in " + delay + " ms");
        return true;
    },

    resetReconnectAttempts() { _reconnectAttempts = 0; },
    getReconnectAttempts() { return _reconnectAttempts; },
};
