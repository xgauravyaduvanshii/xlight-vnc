#!/usr/bin/env python3
"""xLight VNC — WebRTC audio server (aiortc peer + JSON signalling).

Listens on 127.0.0.1:5712 (loopback only). Captures raw s16le 48 kHz stereo
PCM from a PulseAudio/PipeWire monitor source (given as a PARAMETER --
--monitor, never hard-coded), encodes Opus 20 ms frames via aiortc/PyAV,
and streams to the browser over SRTP. Signalling is the minimal JSON
protocol from audio-plan.md §5, carried as newline-delimited JSON over
raw TCP (one message per line). The browser reaches this server through
websockify, which unwraps WebSocket frames to raw TCP -- a WebSocket
server behind websockify can never work (the gateway forwards frame
payloads as raw bytes, so an HTTP upgrade request never arrives), hence
this server speaks NDJSON directly. A plain HTTP GET / still returns a
health line, so `curl http://127.0.0.1:5712/` keeps working.

    client -> server: {"type":"hello","token":"<VNC session token>",
                       "want":"audio"[,"bitrate":96000]}
                      {"type":"offer","sdp":"..."}
                      {"type":"ice","candidate":"..."/null}
                      {"type":"bye"}
    server -> client: {"type":"hello-ok","iceServers":[...]}
                      {"type":"answer","sdp":"..."}   (non-trickle: the
                          answer SDP already contains the server's
                          a=candidate lines; the server sends no "ice"
                          messages of its own)
                      {"type":"error","code":"bad-token"|"no-audio"|"peer-failed",
                       "message":"..."}

Auth: the hello token must equal --token / XLIGHT_AUDIO_TOKEN (the same
VNC session token). A bad token gets an error message and the socket is
closed; no audio ever starts. If no token is configured the server logs a
warning and accepts any token (local-test mode only -- set a token in
production).

Encoder notes (audio-plan.md §4): Opus, application='audio' (music, NOT
voip), VBR, 96 kbps default (64/96/128 selectable per session via hello),
20 ms frames, useinbandfec=1, DTX off. aiortc 1.x hard-codes
application='voip' and 96 kbps in aiortc.codecs.opus.OpusEncoder.reset(),
so this file monkey-patches that method -- see _patch_opus_encoder().
That is the only aiortc behaviour changed, and it is logged at startup.

Capture: ffmpeg reads the monitor source
    ffmpeg -f pulse -i <monitor> -ac 2 -ar 48000 -f s16le -
For testing without PulseAudio, pass --pcm-command, a shell command that
writes raw s16le 48 kHz stereo PCM to stdout (e.g. a lavfi sine generator).

Usage:
    python3 audio-server.py --monitor xlight_out.monitor --token <token>
    python3 audio-server.py --monitor xlight_out.monitor --port 5712 \\
        --stun stun:stun.l.google.com:19302
    python3 audio-server.py --pcm-command \\
        "ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000 -ac 2 \\
         -f s16le -" --token test
"""

import argparse
import asyncio
import fractions
import json
import logging
import os
import shlex
import sys
import time

import av
from aiortc import AudioStreamTrack, RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription
from aiortc.codecs import opus as aiortc_opus

SAMPLE_RATE = 48000
SAMPLES_PER_FRAME = 960          # 20 ms at 48 kHz
BYTES_PER_FRAME = SAMPLES_PER_FRAME * 2 * 2   # s16le, stereo
DEFAULT_STUN = "stun:stun.l.google.com:19302"
HELLO_TIMEOUT = 5.0

log = logging.getLogger("xlight-audio-server")

# Bitrate the (patched) Opus encoder uses for the next peer connection.
# Set per session from the client's hello bitrate (clamped 64k..128k).
CURRENT_BITRATE = 96000


def _patch_opus_encoder():
    """Make aiortc's Opus encoder music-grade (§4).

    aiortc hard-codes application='voip' and bit_rate=96000. We replace
    reset() with one that uses application='audio', in-band FEC, and the
    session bitrate from CURRENT_BITRATE. Everything else (resampler,
    20 ms frames, stereo s16) is copied from the original.
    """
    orig_reset = aiortc_opus.OpusEncoder.reset

    def reset(self):
        self.codec = av.CodecContext.create("libopus", "w")
        self.codec.bit_rate = CURRENT_BITRATE
        self.codec.format = "s16"
        self.codec.layout = "stereo"
        # FEC needs a non-zero expected loss; 5% is a modest default.
        self.codec.options = {
            "application": "audio",
            "fec": "1",
            "packet_loss": "5",
        }
        self.codec.sample_rate = aiortc_opus.SAMPLE_RATE
        self.codec.time_base = aiortc_opus.TIME_BASE
        self.resampler = av.AudioResampler(
            format="s16",
            layout="stereo",
            rate=aiortc_opus.SAMPLE_RATE,
            frame_size=aiortc_opus.SAMPLES_PER_FRAME,
        )
        self.first_packet_pts = None

    aiortc_opus.OpusEncoder.reset = reset
    log.info("Patched aiortc OpusEncoder: application=audio, fec=1, "
             "bitrate set per session (orig reset kept as %s)", orig_reset)


class MonitorTrack(AudioStreamTrack):
    """Audio track fed with 20 ms PCM frames from an ffmpeg subprocess.

    Subclasses aiortc's AudioStreamTrack (1.17 has no next_timestamp()
    on the audio side -- that helper exists only on VideoStreamTrack),
    so timestamps/real-time pacing are managed here: 48 kHz, 960
    samples/frame, pts in 1/48000 units.
    """

    kind = "audio"

    def __init__(self, pcm_cmd):
        super().__init__()
        self._pcm_cmd = pcm_cmd
        self._proc = None
        self._capture_failed = False

    async def _start_capture(self):
        if self._proc is not None:
            return
        log.info("Starting capture: %s", " ".join(self._pcm_cmd))
        self._proc = await asyncio.create_subprocess_exec(
            *self._pcm_cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

    async def recv(self):
        await self._start_capture()
        # Real-time pacing: one 20 ms frame per 20 ms of wall clock.
        if hasattr(self, "_timestamp"):
            self._timestamp += SAMPLES_PER_FRAME
            wait = self._start + (self._timestamp / SAMPLE_RATE) - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
        else:
            self._start = time.monotonic()
            self._timestamp = 0
        pts = self._timestamp
        time_base = fractions.Fraction(1, SAMPLE_RATE)
        data = b""
        try:
            data = await self._proc.stdout.readexactly(BYTES_PER_FRAME)
        except asyncio.IncompleteReadError as exc:
            data = exc.partial or b""
        if len(data) < BYTES_PER_FRAME:
            if not self._capture_failed:
                self._capture_failed = True
                log.error("Capture stream ended (got %d/%d bytes) -- "
                          "sending silence. Check the monitor source.",
                          len(data), BYTES_PER_FRAME)
            # Pad with silence so the track (and the browser) keep running.
            data = data + b"\x00" * (BYTES_PER_FRAME - len(data))
        frame = av.AudioFrame(format="s16", layout="stereo",
                              samples=SAMPLES_PER_FRAME)
        frame.pts = pts
        frame.sample_rate = SAMPLE_RATE
        frame.time_base = time_base
        frame.planes[0].update(data)
        return frame

    async def stop_capture(self):
        if self._proc is not None:
            try:
                self._proc.terminate()
                await asyncio.wait_for(self._proc.wait(), timeout=3.0)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None


def munge_answer_sdp(sdp, bitrate):
    """Set music-grade Opus fmtp on the answer SDP (§4).

    Rewrites the fmtp line for the Opus payload type found on the m=audio
    line: minptime=10; useinbandfec=1; stereo=1; sprop-stereo=1;
    maxaveragebitrate=<bitrate>.
    """
    lines = sdp.split("\r\n")
    opus_pt = None
    for line in lines:
        if line.startswith("m=audio "):
            parts = line.split(" ")
            if len(parts) >= 4:
                opus_pt = parts[3]
            break
    if opus_pt is None:
        return sdp
    out = []
    replaced = False
    for line in lines:
        if line.startswith("a=fmtp:" + opus_pt + " "):
            out.append("a=fmtp:%s minptime=10;useinbandfec=1;stereo=1;"
                       "sprop-stereo=1;maxaveragebitrate=%d"
                       % (opus_pt, bitrate))
            replaced = True
        else:
            out.append(line)
    if not replaced:
        # No fmtp line present: add one after the rtpmap line.
        for i, line in enumerate(out):
            if line.startswith("a=rtpmap:" + opus_pt + " "):
                out.insert(i + 1, "a=fmtp:%s minptime=10;useinbandfec=1;"
                           "stereo=1;sprop-stereo=1;maxaveragebitrate=%d"
                           % (opus_pt, bitrate))
                break
    return "\r\n".join(out)


class AudioSession:
    """One browser connection: signalling WS + one RTCPeerConnection."""

    def __init__(self, args, pcm_cmd, ice_servers, expected_token):
        self.args = args
        self.pcm_cmd = pcm_cmd
        self.ice_servers = ice_servers
        self.expected_token = expected_token
        self.pc = None
        self.track = None
        self.bitrate = args.bitrate

    async def _send(self, writer, msg):
        writer.write((json.dumps(msg) + "\n").encode())
        await writer.drain()

    async def handle(self, reader, writer):
        global CURRENT_BITRATE
        try:
            first = await asyncio.wait_for(reader.readline(), timeout=HELLO_TIMEOUT)
        except asyncio.TimeoutError:
            log.warning("No hello within %.0fs; closing", HELLO_TIMEOUT)
            return
        if not first:
            return
        # Plain HTTP GET (curl health check): answer and close.
        if first.startswith(b"GET "):
            writer.write(b"HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n"
                         b"\r\nxlight-audio-server ok\n")
            await writer.drain()
            return
        try:
            hello = json.loads(first)
        except json.JSONDecodeError:
            await self._send(writer, {"type": "error", "code": "peer-failed",
                                      "message": "hello is not valid JSON"})
            return
        if hello.get("type") != "hello" or hello.get("want") != "audio":
            await self._send(writer, {"type": "error", "code": "no-audio",
                                      "message": "first message must be hello/want=audio"})
            return
        if self.expected_token is not None and hello.get("token") != self.expected_token:
            log.warning("Rejected signalling connection: bad token")
            await self._send(writer, {"type": "error", "code": "bad-token",
                                      "message": "bad token"})
            return
        if isinstance(hello.get("bitrate"), int):
            self.bitrate = max(64000, min(128000, hello["bitrate"]))
        CURRENT_BITRATE = self.bitrate
        log.info("hello ok (bitrate %d bps)", self.bitrate)

        config = RTCConfiguration(iceServers=self.ice_servers)
        if self.args.force_turn:
            config.iceTransportPolicy = "relay"
        self.pc = RTCPeerConnection(configuration=config)
        self.track = MonitorTrack(self.pcm_cmd)
        self.pc.addTrack(self.track)

        # No "icecandidate" handler: aiortc has no such event (that is a
        # browser API). setLocalDescription() awaits ICE gathering and
        # embeds the gathered candidates as a=candidate lines in the
        # answer SDP (non-trickle), which browsers accept. The browser
        # may still trickle its own candidates to us ("ice" messages,
        # handled below).

        await self._send(writer, {
            "type": "hello-ok",
            "iceServers": [{"urls": s.urls} for s in self.ice_servers],
        })

        while True:
            line = await reader.readline()
            if not line:
                break
            try:
                data = json.loads(line)
            except json.JSONDecodeError:
                continue
            mtype = data.get("type")
            if mtype == "bye":
                break
            if mtype == "offer":
                try:
                    offer = RTCSessionDescription(sdp=data["sdp"], type="offer")
                    await self.pc.setRemoteDescription(offer)
                    answer = await self.pc.createAnswer()
                    answer.sdp = munge_answer_sdp(answer.sdp, self.bitrate)
                    await self.pc.setLocalDescription(answer)
                    await self._send(writer, {"type": "answer", "sdp": self.pc.localDescription.sdp})
                    log.info("Sent answer (bitrate %d)", self.bitrate)
                except Exception as exc:
                    log.exception("Offer handling failed")
                    await self._send(writer, {"type": "error", "code": "peer-failed",
                                              "message": str(exc)})
                    break
            elif mtype == "ice":
                cand = data.get("candidate")
                if cand:
                    try:
                        from aiortc.sdp import candidate_from_sdp
                        await self.pc.addIceCandidate(candidate_from_sdp(cand))
                    except Exception:
                        log.warning("Ignoring unparsable ICE candidate")
        log.info("Signalling socket closed")

    async def close(self):
        if self.pc is not None:
            await self.pc.close()
            self.pc = None
        if self.track is not None:
            await self.track.stop_capture()
            self.track = None


def build_pcm_cmd(args):
    """Command producing raw s16le 48 kHz stereo PCM on stdout."""
    if args.pcm_command:
        return shlex.split(args.pcm_command)
    if not args.monitor:
        raise SystemExit(
            "error: --monitor <pulse monitor source> is required "
            "(e.g. xlight_out.monitor), or use --pcm-command for testing")
    return ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-f", "pulse", "-i", args.monitor,
            "-ac", "2", "-ar", "48000", "-f", "s16le", "-"]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1",
                        help="bind address (default 127.0.0.1; loopback only)")
    parser.add_argument("--port", type=int, default=5712)
    parser.add_argument("--monitor",
                        help="PulseAudio/PipeWire monitor source, e.g. xlight_out.monitor")
    parser.add_argument("--pcm-command",
                        help="shell command writing raw s16le 48k stereo PCM "
                             "to stdout (test mode, overrides --monitor)")
    parser.add_argument("--token", default=os.environ.get("XLIGHT_AUDIO_TOKEN"),
                        help="VNC session token (or XLIGHT_AUDIO_TOKEN env). "
                             "If unset, any token is accepted (test mode only).")
    parser.add_argument("--bitrate", type=int, default=96000,
                        help="default Opus bitrate bps (64000/96000/128000)")
    parser.add_argument("--stun", default=DEFAULT_STUN,
                        help="STUN server URL (default %(default)s). "
                             "Pass --stun '' for host candidates only "
                             "(no STUN query -- useful where UDP to the "
                             "public internet is blocked).")
    parser.add_argument("--turn-url", default=None,
                        help="TURN server URL, e.g. turn:host:3478")
    parser.add_argument("--turn-user", default=None)
    parser.add_argument("--turn-pass", default=None)
    parser.add_argument("--force-turn", action="store_true",
                        help="ICE relay-only (audio_force_turn setting)")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if args.token is None:
        log.warning("No --token / XLIGHT_AUDIO_TOKEN set: accepting ANY "
                    "token. Set a token in production.")
    pcm_cmd = build_pcm_cmd(args)
    _patch_opus_encoder()

    ice_servers = []
    if args.stun:
        ice_servers.append(RTCIceServer(urls=args.stun))
    if args.turn_url:
        ice_servers.append(RTCIceServer(urls=args.turn_url,
                                        username=args.turn_user,
                                        credential=args.turn_pass))

    async def client_connected(reader, writer):
        session = AudioSession(args, pcm_cmd, ice_servers, args.token)
        try:
            await session.handle(reader, writer)
        finally:
            await session.close()
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def serve():
        server = await asyncio.start_server(client_connected, args.host, args.port)
        log.info("xLight audio server listening on %s:%d (monitor: %s)",
                 args.host, args.port,
                 args.monitor or ("pcm-command: " + (args.pcm_command or "")))
        async with server:
            await server.serve_forever()

    asyncio.run(serve())


if __name__ == "__main__":
    main()
