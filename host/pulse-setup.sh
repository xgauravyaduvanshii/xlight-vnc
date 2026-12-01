#!/bin/bash
# xLight VNC — host audio plumbing (audio-plan.md §3.1).
#
# Creates the null sink "xlight_out" (headless hosts have no sound card),
# makes it the default sink, and self-tests capture on its monitor source
# (xlight_out.monitor). Run as the DESKTOP user, not root.
#
# Usage:
#   ./pulse-setup.sh [--sink xlight_out] [--test-seconds 2]
#
# Verifies capture by reading a few seconds from the monitor source and
# checking for non-zero bytes. All-zero bytes while music plays means the
# player is on the wrong sink (move it: pactl move-sink-input <id>
# xlight_out) -- the most common first-run failure.
set -euo pipefail

SINK="${XLIGHT_AUDIO_SINK:-xlight_out}"
TEST_SECONDS=2

while [ $# -gt 0 ]; do
    case "$1" in
        --sink) SINK="$2"; shift 2 ;;
        --test-seconds) TEST_SECONDS="$2"; shift 2 ;;
        *) echo "usage: $0 [--sink xlight_out] [--test-seconds 2]" >&2; exit 2 ;;
    esac
done

if ! command -v pactl >/dev/null 2>&1; then
    echo "error: pactl not found -- no PulseAudio/PipeWire (pipewire-pulse) server is running for this user." >&2
    echo "Install/start PulseAudio or PipeWire first; audio is a host-setup problem, not a client bug." >&2
    exit 1
fi

if ! pactl info >/dev/null 2>&1; then
    echo "error: 'pactl info' failed -- no audio server reachable for this user." >&2
    exit 1
fi

if pactl list sinks short | awk '{print $2}' | grep -qx "$SINK"; then
    echo "Sink $SINK already exists."
else
    echo "Creating null sink $SINK ..."
    pactl load-module module-null-sink sink_name="$SINK" \
        sink_properties=device.description=xLight_Audio
fi

pactl set-default-sink "$SINK"
echo "Default sink is now $SINK; monitor source is $SINK.monitor"
echo
echo "Capture self-test: reading $TEST_SECONDS s from $SINK.monitor ..."
echo "(Play music on the desktop now if you want a non-zero result.)"

if command -v parec >/dev/null 2>&1; then
    if parec --device="$SINK.monitor" --format=s16le --rate=48000 --channels=2 \
            2>/dev/null | head -c $((48000 * 2 * 2 * TEST_SECONDS)) \
            | od -An -t x1 | grep -qv " 00" ; then
        echo "PASS: capture from $SINK.monitor returned non-zero audio bytes."
    else
        echo "NOTE: capture returned only zeroes -- no app is playing on $SINK right now."
        echo "Start a player (it will use the default sink $SINK) and re-run this script."
    fi
else
    # parec missing: same check via ffmpeg.
    if ffmpeg -nostdin -hide_banner -loglevel error -f pulse -i "$SINK.monitor" \
            -t "$TEST_SECONDS" -ac 2 -ar 48000 -f s16le - 2>/dev/null \
            | od -An -t x1 | grep -qv " 00"; then
        echo "PASS: capture from $SINK.monitor returned non-zero audio bytes."
    else
        echo "NOTE: capture returned only zeroes -- no app is playing on $SINK right now."
        echo "Start a player (it will use the default sink $SINK) and re-run this script."
    fi
fi

echo
echo "Monitor source to pass to the audio processes: $SINK.monitor"
