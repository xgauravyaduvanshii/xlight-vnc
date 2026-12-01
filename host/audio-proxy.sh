#!/bin/bash
# xLight VNC — audio proxy for the WebSocket / MSE fallback transport.
#
# Listens on 127.0.0.1:5711 (loopback only). Per browser connection it:
#   1. reads the text handshake from the socket
#        CD:<codec>\nBR:<bitrate>\nSR:<sampleRate>\n\n
#      (sent by app/audio.js; the gateway already authenticated the token)
#   2. captures raw s16le 48 kHz stereo PCM from a PulseAudio/PipeWire
#      monitor source and encodes Opus into a live WebM stream
#      (streamable=true, 50 ms clusters) written back to the socket.
#
# Encoder (audio-plan.md §3.3/§4, music-grade):
#   GStreamer (preferred, if gst-launch-1.0 is installed):
#     opusenc audio-type=audio bitrate=<bps> bitrate-type=0 (VBR)
#       complexity=10 frame-size=20
#     webmmux streamable=true min-cluster-duration=50000000
#   ffmpeg (fallback, used when GStreamer is absent -- THIS IS THE CASE
#   ON THIS VM, where gstreamer1.0-tools is not installed):
#     libopus -b:a <kbps> -application audio -vbr on -frame_duration 20
#     -f webm -cluster_time_limit 50 (50 ms clusters)
#
# Which encoder was chosen is printed at startup ("Using encoder: ...").
#
# Usage:
#   ./audio-proxy.sh --monitor xlight_out.monitor [--port 5711] [--bitrate 96000]
#   XLIGHT_TEST_SINE=1 ./audio-proxy.sh --port 5711   # test mode: 440 Hz
#       sine instead of a PulseAudio monitor (no audio server needed)
#
# The websockify/gateway route is:  audio: -> 127.0.0.1:5711
# (same credential as the VNC token; see host/README.md).
set -euo pipefail

PORT=5711
BITRATE="${XLIGHT_AUDIO_BITRATE:-96000}"
MONITOR="${XLIGHT_AUDIO_MONITOR:-}"
TEST_SINE="${XLIGHT_TEST_SINE:-0}"

# PCM source: raw s16le 48 kHz stereo on stdout.
pcm_source() {
    if [ "$TEST_SINE" = "1" ]; then
        exec ffmpeg -nostdin -hide_banner -loglevel error \
            -f lavfi -i "sine=frequency=440:sample_rate=48000" \
            -ac 2 -ar 48000 -f s16le -
    else
        exec ffmpeg -nostdin -hide_banner -loglevel error \
            -f pulse -i "$MONITOR" -ac 2 -ar 48000 -f s16le -
    fi
}

# Encode PCM from stdin to live WebM/Opus on stdout.
encode_gst() {
    exec gst-launch-1.0 -q fdsrc fd=0 \
        ! rawaudioparse format=pcm pcm-format=s16le sample-rate=48000 num-channels=2 \
        ! audioconvert ! audioresample \
        ! opusenc audio-type=audio bitrate="$BITRATE" bitrate-type=0 \
            complexity=10 frame-size=20 \
        ! webmmux streamable=true min-cluster-duration=50000000 \
        ! fdsink fd=1
}

encode_ffmpeg() {
    local kbps=$((BITRATE / 1000))
    exec ffmpeg -nostdin -hide_banner -loglevel error \
        -f s16le -ar 48000 -ac 2 -i - \
        -c:a libopus -b:a "${kbps}k" -application audio -vbr on \
        -frame_duration 20 \
        -f webm -cluster_time_limit 50 -cluster_size_limit 2000000 -
}

# One connection (run by socat per connection; stdin/stdout = the socket).
serve_one() {
    # Read the handshake (text lines until a blank line). The gateway has
    # already authenticated the token; this just agrees codec/bitrate.
    local line codec="" br="$BITRATE"
    while IFS= read -r line; do
        [ -z "$line" ] && break
        case "$line" in
            CD:*) codec="${line#CD:}" ;;
            BR:*) br="${line#BR:}" ;;
            SR:*) ;;
        esac
    done
    if [ -n "$codec" ] && [ "$codec" != "opus" ]; then
        echo "xlight-audio-proxy: unsupported codec $codec" >&2
        return 0
    fi
    case "$br" in
        64000|96000|128000) BITRATE="$br" ;;
        *) echo "xlight-audio-proxy: ignoring unsupported bitrate $br, using $BITRATE" >&2 ;;
    esac
    # Stream: PCM source -> encoder -> socket (stdout).
    # XLIGHT_AUDIO_ENCODER=ffmpeg forces the ffmpeg path (needed on hosts
    # where gst-launch-1.0 exists but its opusenc rejects audio-type).
    if [ "${XLIGHT_AUDIO_ENCODER:-}" = "ffmpeg" ]; then
        pcm_source | encode_ffmpeg
    elif command -v gst-launch-1.0 >/dev/null 2>&1; then
        pcm_source | encode_gst
    else
        pcm_source | encode_ffmpeg
    fi
}

# Per-connection mode (invoked by socat as "$0 _serve_one"); the monitor
# and bitrate arrive via the exported environment.
if [ "${1:-}" = "_serve_one" ]; then
    serve_one
    exit 0
fi

while [ $# -gt 0 ]; do
    case "$1" in
        --port)    PORT="$2"; shift 2 ;;
        --bitrate) BITRATE="$2"; shift 2 ;;
        --monitor) MONITOR="$2"; shift 2 ;;
        *) echo "usage: $0 [--port 5711] [--bitrate 96000] [--monitor <source>]" >&2; exit 2 ;;
    esac
done

if [ "$TEST_SINE" != "1" ] && [ -z "$MONITOR" ]; then
    echo "error: --monitor <pulse monitor source> is required (e.g. xlight_out.monitor)," >&2
    echo "       or set XLIGHT_TEST_SINE=1 for the sine-wave test mode." >&2
    exit 2
fi

if ! command -v socat >/dev/null 2>&1; then
    echo "error: socat is required (audio-proxy.sh)" >&2
    exit 1
fi

if [ "${XLIGHT_AUDIO_ENCODER:-}" = "ffmpeg" ]; then
    ENCODER="ffmpeg (forced by XLIGHT_AUDIO_ENCODER)"
elif command -v gst-launch-1.0 >/dev/null 2>&1; then
    ENCODER="gstreamer"
else
    ENCODER="ffmpeg (gstreamer not installed -- using ffmpeg WebM fallback)"
fi
echo "xlight-audio-proxy: listening on 127.0.0.1:$PORT (monitor: ${MONITOR:-sine-test}, bitrate: $BITRATE)"
echo "xlight-audio-proxy: using encoder: $ENCODER"

export XLIGHT_AUDIO_MONITOR="$MONITOR"
export XLIGHT_AUDIO_BITRATE="$BITRATE"
export XLIGHT_TEST_SINE="$TEST_SINE"
exec socat "TCP-LISTEN:$PORT,bind=127.0.0.1,fork,reuseaddr" \
    "EXEC:$0 _serve_one"
