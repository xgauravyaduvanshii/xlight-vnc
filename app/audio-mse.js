/*
 * xLight VNC — WebSocket / MSE fallback audio player (own code).
 * Follows the MediaSource pattern (mode 'sequence', drift check, quota
 * handling) described in audio-plan.md §1.2/§6.1. No plugin code copied.
 *
 * Feed it WebM/Opus chunks from the audio proxy (host/audio-proxy.sh).
 * MIME: audio/webm; codecs="opus".
 */

import * as Log from "../core/util/logging.js";

const MIME_TYPE = 'audio/webm; codecs="opus"';

// Seconds of buffered audio we keep when the quota is exceeded.
const BUFFER_MIN_REMAIN = 30;
// Drift (seconds behind the live edge) that triggers a resync.
const DRIFT_LIMIT = 1.0;
// How often the drift check runs (ms).
const DRIFT_CHECK_MS = 5000;

export function isMSESupported() {
    return typeof window !== "undefined" &&
        typeof window.MediaSource !== "undefined" &&
        window.MediaSource.isTypeSupported(MIME_TYPE);
}

export class MediaSourcePlayer {
    constructor(audioEl) {
        this.audioEl = audioEl;
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.queue = [];
        this.appending = false;
        this.driftTimer = null;
        this.started = false;
        this.closed = false;
    }

    attach() {
        if (this.mediaSource) {
            return;
        }
        this.closed = false;
        this.mediaSource = new MediaSource();
        this.audioEl.src = URL.createObjectURL(this.mediaSource);
        this.mediaSource.addEventListener("sourceopen", () => {
            this._onSourceOpen();
        }, { once: true });
        this.driftTimer = window.setInterval(() => this._checkDrift(), DRIFT_CHECK_MS);
    }

    _onSourceOpen() {
        if (this.closed || !this.mediaSource) {
            return;
        }
        try {
            this.sourceBuffer = this.mediaSource.addSourceBuffer(MIME_TYPE);
        } catch (err) {
            // Unsupported MIME on this browser; caller surfaces the error.
            this._fail(err);
            return;
        }
        this.sourceBuffer.mode = "sequence";
        this.sourceBuffer.addEventListener("updateend", () => {
            this.appending = false;
            this._drainQueue();
        });
        this._drainQueue();
    }

    // Queue a WebM chunk (ArrayBuffer / Uint8Array) for appending.
    feed(data) {
        if (this.closed) {
            return;
        }
        this.queue.push(data);
        this._drainQueue();
    }

    _drainQueue() {
        if (!this.sourceBuffer || this.appending || this.queue.length === 0) {
            return;
        }
        if (this.mediaSource.readyState !== "open") {
            return;
        }
        this.appending = true;
        const chunk = this.queue.shift();
        try {
            this.sourceBuffer.appendBuffer(chunk);
        } catch (err) {
            this.appending = false;
            if (err && err.name === "QuotaExceededError") {
                this._dropOldBuffer();
                // Re-queue the chunk so it is retried after the trim.
                this.queue.unshift(chunk);
                this._drainQueue();
            } else {
                this._fail(err);
            }
        }
    }

    _dropOldBuffer() {
        if (!this.sourceBuffer || this.sourceBuffer.buffered.length === 0) {
            return;
        }
        try {
            const end = this.sourceBuffer.buffered.end(0);
            const removeEnd = end - BUFFER_MIN_REMAIN;
            if (removeEnd > 0) {
                this.sourceBuffer.remove(0, removeEnd);
            }
        } catch (err) {
            // Trimming is best-effort; a failed trim just leaves more buffered.
            Log.Warn("xLight audio: buffer trim failed", err);
        }
    }

    _checkDrift() {
        if (this.closed || !this.sourceBuffer ||
            this.sourceBuffer.buffered.length === 0) {
            return;
        }
        try {
            const liveEdge = this.sourceBuffer.buffered.end(0);
            const drift = liveEdge - this.audioEl.currentTime;
            if (drift > DRIFT_LIMIT) {
                // Live edge: jump to the newest buffered audio, discard the lag.
                this.audioEl.currentTime = liveEdge;
            }
        } catch (err) {
            // currentTime seeks on a live stream can throw; ignore and retry.
        }
    }

    // Start playback. Must be called from (or after) a user gesture.
    async play() {
        if (!this.started) {
            this.started = true;
        }
        return this.audioEl.play();
    }

    _fail(err) {
        if (this.onError) {
            this.onError(err);
        }
    }

    close() {
        this.closed = true;
        if (this.driftTimer !== null) {
            window.clearInterval(this.driftTimer);
            this.driftTimer = null;
        }
        this.queue = [];
        if (this.sourceBuffer && this.mediaSource &&
            this.mediaSource.readyState === "open") {
            try {
                this.mediaSource.endOfStream();
            } catch (err) {
                // Already closed; ignore.
            }
        }
        this.sourceBuffer = null;
        if (this.audioEl.src) {
            URL.revokeObjectURL(this.audioEl.src);
            this.audioEl.removeAttribute("src");
        }
        this.mediaSource = null;
        this.started = false;
    }
}

export default MediaSourcePlayer;
