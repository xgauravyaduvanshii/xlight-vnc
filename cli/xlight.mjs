#!/usr/bin/env node
/*
 * xLight VNC — command line: `xlight`
 *
 * One command to run the whole thing. With no arguments it shows a
 * numbered menu:
 *
 *   1. Start xLight VNC
 *   2. Start xLight VNC with password
 *   3. Start xLight VNC without password
 *   4. Start xLight VNC with password + tunl
 *   5. Start xLight VNC without password + tunl
 *   6. Login tunl
 *
 * The same choices work without the menu, for example:
 *
 *   xlight start                    (option 1)
 *   xlight start --password         (option 2)
 *   xlight start --no-password      (option 3)
 *   xlight start --password --tunl  (option 4)
 *   xlight start --no-password --tunl (option 5)
 *   xlight login-tunl               (option 6)
 *   xlight stop     — stop the running stack
 *   xlight status   — is it running, and where?
 *   xlight autostart on|off|status
 *
 * Starting runs the stack IN THE BACKGROUND by default: the proxy
 * (and the tunl service, when needed) keep running after this
 * command returns, and start again on their own when the computer
 * restarts (systemd user service on Linux). Use --foreground to keep
 * everything in this terminal instead (handy for debugging).
 *
 * What runs where:
 *   - The VNC server shares this computer's screen. When none is
 *     running, xlight sets one up itself: TigerVNC on Linux,
 *     TightVNC on Windows, Screen Sharing on macOS
 *     (--no-auto-setup turns that off).
 *   - The audio stack (Linux): PulseAudio + the xlight_out null
 *     sink + the audio server (5712, WebRTC) and proxy (5711,
 *     WebSocket). On every start xlight checks first and only
 *     installs/starts what is missing (--no-audio turns that off).
 *   - The proxy (utils/novnc_proxy, websockify) serves the xLight
 *     web page on port 6080 and connects browsers to the VNC server.
 *     When the audio stack is ready it runs with token routing, so
 *     ?token=audio reaches the audio proxy instead of the VNC server.
 *   - A browser: if none is installed, xlight installs one (Google
 *     Chrome, Chromium as a fallback) and makes it the default.
 *     An installed browser is left alone.
 *   - The tunl service (host/tunl-server.mjs) gives the screen a
 *     public https://....tunl.cloud link, only for options 4 and 5.
 *
 * Passwords and tokens are never printed, never logged, and never
 * committed. The VNC password is the VNC server's password (set with
 * vncpasswd on Linux); the tunl token lives in the tunl CLI's own
 * config file (~/.urmate-tunnel/config.json).
 *
 * Copyright (C) 2026 The xLight authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 */

import { spawn, execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PKG_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..");
const HOME = os.homedir();
const IS_LINUX = process.platform === "linux";
const IS_WINDOWS = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

const CONFIG_DIR = path.join(HOME, ".config", "xlight");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const CACHE_DIR = path.join(HOME, ".cache", "xlight");
const LOG_DIR = path.join(CACHE_DIR, "logs");
const PID_FILE = path.join(CACHE_DIR, "xlight.pid");
const TUNL_CONFIG_DIR = path.join(HOME, ".urmate-tunnel");
const TUNL_CONFIG_FILE = path.join(TUNL_CONFIG_DIR, "config.json");
const TUNL_TOKENS_URL = "https://urmate.tech/dashboard/tunnel/settings/api-tokens";
const SYSTEMD_UNIT = path.join(HOME, ".config", "systemd", "user", "xlight-vnc.service");

const DEFAULT_PROXY_PORT = 6080;
const DEFAULT_TUNL_PORT = parseInt(process.env.XLIGHT_TUNL_PORT || "6081", 10) || 6081;
// Oldest tunl-cli that forwards websockets. The edge relays a VNC
// connection as ws.open frames, and tunl-cli only learned to answer
// them in 0.1.2 — an older helper silently drops them, so a Connect
// through tunl hangs until the edge's 60s timeout fires.
const TUNL_MIN_CLI_VERSION = "0.1.2";
const DEFAULT_VNC_HOST = "127.0.0.1";
const DEFAULT_VNC_PORT = 5901;

// Audio stack (Linux): the null sink everything plays into, the
// WebRTC server and the WebSocket proxy, the token routing file for
// the gateway, and the Python environment for the audio server.
// All runtime state lives under ~/.cache/xlight — a global npm
// install may be read-only, so nothing is written into the
// install directory itself.
const AUDIO_SINK = "xlight_out";
const AUDIO_SERVER_PORT = 5712;
const AUDIO_PROXY_PORT = 5711;
const AUDIO_VENV_DIR = path.join(CACHE_DIR, "audio-venv");
const AUDIO_LIB_DIR = path.join(CACHE_DIR, "audio-lib");
const TOKEN_FILE = path.join(CACHE_DIR, "token.cfg");

const VERSION = "1.1.1";

// Piping output to `head` closes the pipe early; do not crash on it.
process.stdout.on("error", (e) => {
    if (e && e.code === "EPIPE") { process.exit(0); }
});

// ---------------------------------------------------------------- helpers

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function out(line = "") { process.stdout.write(line + "\n"); }
function err(line = "") { process.stderr.write(line + "\n"); }

function isInteractive() {
    return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function readJsonFile(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return fallback;
    }
}

function writeJsonFile(file, obj, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode });
    try { fs.chmodSync(file, mode); } catch { /* best effort */ }
}

function loadConfig() {
    return readJsonFile(CONFIG_FILE, {});
}

function saveConfig(cfg) {
    writeJsonFile(CONFIG_FILE, cfg, 0o600);
}

// One stdin consumer for the whole process. The menu, the yes/no
// questions and the hidden password prompts all share it — a
// readline interface per prompt would buffer ahead and throw the
// rest away when closed, so a password typed after the menu choice
// would never arrive. Lines are split here; raw mode (hidden input)
// reads the same buffer char by char.
const stdinState = {
    buffer: "",
    lineWaiters: [],
    rawWaiters: [],
    attached: false,
    ended: false,
};

function stdinAttach() {
    if (stdinState.attached) { return; }
    stdinState.attached = true;
    const stdin = process.stdin;
    stdin.on("data", (chunk) => {
        stdinState.buffer += chunk.toString("utf8");
        drainStdin();
    });
    stdin.on("end", () => { stdinState.ended = true; drainStdin(); });
    stdin.resume();
}

function drainStdin() {
    // Raw-mode waiters get one char at a time.
    while (stdinState.rawWaiters.length > 0 && stdinState.buffer.length > 0) {
        const ch = stdinState.buffer[0];
        stdinState.buffer = stdinState.buffer.slice(1);
        stdinState.rawWaiters.shift()(ch);
    }
    // Line waiters get whole lines.
    while (stdinState.lineWaiters.length > 0) {
        const idx = stdinState.buffer.indexOf("\n");
        if (idx === -1) { break; }
        let line = stdinState.buffer.slice(0, idx);
        stdinState.buffer = stdinState.buffer.slice(idx + 1);
        if (line.endsWith("\r")) { line = line.slice(0, -1); }
        stdinState.lineWaiters.shift()(line);
    }
    // EOF: wake everyone up with null.
    if (stdinState.ended) {
        while (stdinState.lineWaiters.length > 0) { stdinState.lineWaiters.shift()(null); }
        while (stdinState.rawWaiters.length > 0) { stdinState.rawWaiters.shift()(null); }
    }
}

// Next line of input, or null on EOF.
function readLine() {
    stdinAttach();
    process.stdin.resume();
    return new Promise((resolve) => {
        stdinState.lineWaiters.push(resolve);
        drainStdin();
    });
}

// Next raw char (hidden input on a terminal), or null on EOF.
function readRawChar() {
    stdinAttach();
    process.stdin.resume();
    return new Promise((resolve) => {
        stdinState.rawWaiters.push(resolve);
        drainStdin();
    });
}

// One line of input on a real terminal, read in raw mode so the
// program controls the echo itself: with echo, the user sees what
// they type (menu, yes/no); without echo, nothing shows (password).
// Raw mode matters for type-ahead too — in cooked mode the terminal
// echoes everything as it arrives, including a password pasted
// before its prompt appears. With piped stdin there is no terminal,
// so lines come from the shared reader instead.
async function readLineRaw(echo) {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = "";
    try {
        while (true) {
            const ch = await readRawChar();
            if (ch === null) { break; } // EOF
            if (ch === "\r" || ch === "\n") { break; }
            if (ch === "\u0003") { // Ctrl+C
                process.stdout.write("\n");
                process.exit(130);
            }
            if (ch === "\u007f" || ch === "\b") {
                if (value.length > 0) {
                    value = value.slice(0, -1);
                    if (echo) { process.stdout.write("\b \b"); }
                }
                continue;
            }
            value += ch;
            if (echo) { process.stdout.write(ch); }
        }
    } finally {
        try { stdin.setRawMode(false); } catch { /* not a tty anymore */ }
    }
    process.stdout.write("\n");
    return value;
}

// One-line question on stdin (shared reader, works after the menu
// and with piped stdin too).
async function askLine(question) {
    process.stdout.write(question);
    if (process.stdin.isTTY) { return readLineRaw(true); }
    return (await readLine()) || "";
}

async function askYesNo(question, defaultYes = true) {
    const hint = defaultYes ? "[Y/n]" : "[y/N]";
    const answer = (await askLine(question + " " + hint + " ")).trim().toLowerCase();
    if (answer === "") { return defaultYes; }
    return answer === "y" || answer === "yes";
}

// Hidden input: no echo on a real terminal. With piped stdin there
// is no terminal to hide from, so it falls back to a plain line read.
async function promptHidden(question) {
    process.stdout.write(question);
    if (!process.stdin.isTTY) {
        return (await readLine()) || "";
    }
    return readLineRaw(false);
}

function findBin(name) {
    try {
        const cmd = IS_WINDOWS ? "where" : "which";
        const found = execFileSync(cmd, [name], { timeout: 10000, encoding: "utf8" });
        return (found || "").trim().split(/\r?\n/)[0] || null;
    } catch {
        return null;
    }
}

function execCapture(cmd, args, opts = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { timeout: opts.timeout || 30000 }, (error, stdout, stderr) => {
            resolve({ code: error ? (error.code ?? 1) : 0, stdout: stdout || "", stderr: stderr || "" });
        });
    });
}

function tcpConnect(host, port, timeoutMs = 2000) {
    return new Promise((resolve) => {
        const sock = net.connect(port, host);
        const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
        sock.once("connect", () => { clearTimeout(timer); sock.destroy(); resolve(true); });
        sock.once("error", () => { clearTimeout(timer); resolve(false); });
    });
}

function httpJson(url, { method = "GET", body = null, timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
        const lib = url.startsWith("https:") ? https : http;
        const req = lib.request(url, {
            method,
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            timeout: timeoutMs,
        }, (res) => {
            let data = "";
            res.on("data", (chunk) => { data += chunk; });
            res.on("end", () => {
                let parsed = {};
                try { parsed = data ? JSON.parse(data) : {}; } catch { /* non-JSON */ }
                resolve({ status: res.statusCode || 0, body: parsed, text: data });
            });
        });
        req.on("timeout", () => { req.destroy(new Error("timeout")); });
        req.on("error", reject);
        if (body !== null) { req.write(JSON.stringify(body)); }
        req.end();
    });
}

async function waitForHttp(url, timeoutMs = 20000, intervalMs = 500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await httpJson(url, { timeoutMs: 3000 });
            if (res.status === 200) { return true; }
        } catch { /* not up yet */ }
        await sleep(intervalMs);
    }
    return false;
}

function isPidAlive(pid) {
    if (!pid) { return false; }
    try { process.kill(pid, 0); return true; } catch { return false; }
}

async function killPid(pid, waitMs = 3000) {
    if (!pid || !isPidAlive(pid)) { return; }
    try { process.kill(pid, "SIGTERM"); } catch { return; }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        if (!isPidAlive(pid)) { return; }
        await sleep(200);
    }
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
}

// Open a URL in the default browser. Never crashes the CLI: on a
// headless machine (a Codespace, a container, no display) there is
// no browser to open, and a missing helper (no xdg-open) arrives as
// an async "error" event on the child, not a throw — the old code
// had no handler for it, so the process died with an unhandled
// "spawn xdg-open ENOENT" after "Successfully done!" was already
// printed. Returns true when a browser was asked to open; the
// caller prints the URL either way.
function openBrowser(url) {
    if (IS_LINUX && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) { return false; }
    if (process.env.CODESPACE_NAME || process.env.CODESPACES || process.env.REMOTE_CONTAINERS) {
        return false; // the user opens the printed URL in their own browser
    }
    try {
        const cmd = IS_WINDOWS ? "cmd" : IS_LINUX ? "xdg-open" : "open";
        const args = IS_WINDOWS ? ["/c", "start", "", url] : [url];
        const child = spawn(cmd, args, { stdio: "ignore", detached: true });
        child.on("error", () => { /* no helper installed — the URL is printed anyway */ });
        child.unref();
        return true;
    } catch { return false; }
}

// ---------------------------------------------------------------- VNC server

// What security types does the VNC server offer? RFB 3.8: the server
// sends its version, we echo it, then it sends a count + list.
// Type 1 = None (no password), 2 = VNC auth. Returns the list, or
// null when the server did not answer like a VNC server.
// Note: every connect that disconnects without authenticating counts
// toward TigerVNC's brute-force blacklist, so call this sparingly —
// a blacklisted host gets version 3.3 with type 0, returned as [0].
function probeRfbSecurity(host, port, timeoutMs = 3000) {
    return new Promise((resolve) => {
        const sock = net.connect(port, host);
        let buf = Buffer.alloc(0);
        let stage = 0;
        let version = "";
        const timer = setTimeout(() => { sock.destroy(); resolve(null); }, timeoutMs);
        const done = (result) => { clearTimeout(timer); sock.destroy(); resolve(result); };
        sock.on("connect", () => { /* wait for the banner */ });
        sock.on("data", (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (stage === 0 && buf.length >= 12) {
                version = buf.subarray(0, 12).toString("ascii");
                if (!version.startsWith("RFB ")) { done(null); return; }
                sock.write(version);
                stage = 1;
                buf = buf.subarray(12);
            }
            if (stage === 1) {
                if (version === "RFB 003.003") {
                    if (buf.length >= 4) { done([buf.readUInt32BE(0)]); }
                    return;
                }
                if (buf.length >= 1) {
                    const count = buf[0];
                    if (buf.length >= 1 + count) {
                        done([...buf.subarray(1, 1 + count)]);
                    }
                }
            }
        });
        sock.on("error", () => done(null));
    });
}

function vncDisplay(port) {
    return Math.max(0, port - 5900);
}

// encrypted form to ~/.vnc/passwd (mode 600). Never prints the
// password. Returns true when it worked.
async function setVncPassword(password) {
    const vncpasswd = findBin("vncpasswd");
    if (!vncpasswd) { return false; }
    const vncDir = path.join(HOME, ".vnc");
    fs.mkdirSync(vncDir, { recursive: true, mode: 0o700 });
    const passwdFile = path.join(vncDir, "passwd");
    return new Promise((resolve) => {
        const child = spawn(vncpasswd, ["-f"], { stdio: ["pipe", "pipe", "pipe"] });
        let encrypted = Buffer.alloc(0);
        child.stdout.on("data", (chunk) => { encrypted = Buffer.concat([encrypted, chunk]); });
        child.on("error", () => resolve(false));
        child.on("close", (code) => {
            if (code !== 0 || encrypted.length === 0) { resolve(false); return; }
            try {
                fs.writeFileSync(passwdFile, encrypted, { mode: 0o600 });
                fs.chmodSync(passwdFile, 0o600);
                resolve(true);
            } catch { resolve(false); }
        });
        child.stdin.end(password + "\n");
    });
}

async function startVncServer(vncHost, vncPort, noPassword) {
    const display = vncDisplay(vncPort);
    const args = [
        ":" + display,
        "-localhost", vncHost === "127.0.0.1" ? "yes" : "no",
        "-geometry", "1280x720",
        "-depth", "16",
    ];
    if (noPassword) { args.push("-SecurityTypes", "None"); }
    const res = await execCapture("vncserver", args, { timeout: 30000 });
    if (res.code !== 0) {
        err("Could not start the VNC server:");
        err((res.stdout + res.stderr).trim());
        return false;
    }
    return await waitForTcp(vncHost, vncPort, 15000);
}

async function waitForTcp(host, port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await tcpConnect(host, port, 1000)) { return true; }
        await sleep(500);
    }
    return false;
}

async function stopVncServer(vncPort) {
    const display = vncDisplay(vncPort);
    await execCapture("vncserver", ["-kill", ":" + display], { timeout: 15000 });
    await sleep(1000);
}

// ---------------------------------------------------------------- auto-setup
//
// When `xlight start` finds no VNC server, it does not just give up:
// it detects the system first (Windows / macOS / Linux / Codespace)
// and sets a server up by itself, then carries on with the normal
// start. Use --no-auto-setup to get the old behaviour instead
// (a plain "no VNC server" error).
//
// Linux: TigerVNC + a small desktop, from the system package
// manager — the same pieces codespace-setup.sh installs.
// Windows: TightVNC, silent MSI install, registered as a service.
// macOS: the built-in Screen Sharing server, via Apple's kickstart
// tool. The Windows and macOS paths are written from the vendors'
// documented commands; they could not be run on this Linux VM, so
// they are untested — see the note on each one.

let aptListUpdated = false;

function detectEnvironment() {
    const platform = IS_WINDOWS ? "windows" : IS_MAC ? "macos" : "linux";
    const isCodespace = !!(process.env.CODESPACE_NAME || process.env.CODESPACES ||
        process.env.REMOTE_CONTAINERS);
    let isContainer = false;
    try {
        isContainer = fs.existsSync("/.dockerenv");
        if (!isContainer) {
            const cgroup = fs.readFileSync("/proc/self/cgroup", "utf8");
            isContainer = /docker|kubepods|containerd/.test(cgroup);
        }
    } catch { /* not a container, or /proc is not there */ }
    let distroId = "";
    if (platform === "linux") {
        try {
            const release = fs.readFileSync("/etc/os-release", "utf8");
            for (const line of release.split("\n")) {
                const m = line.match(/^ID=(.*)$/);
                if (m) { distroId = m[1].replace(/^"|"$/g, ""); }
            }
        } catch { /* no os-release (odd Linux, or none at all) */ }
    }
    const pkgManager = platform === "linux" ? detectPackageManager() : null;
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const hasSudo = !!findBin("sudo");
    const label = platform === "windows" ? "Windows" :
        platform === "macos" ? "macOS" :
            isCodespace ? "GitHub Codespace (Linux" + (distroId ? ", " + distroId : "") + ")" :
                "Linux" + (distroId ? " (" + distroId + ")" : "");
    return { platform, isCodespace, isContainer, distroId, pkgManager, isRoot, hasSudo, label };
}

function detectPackageManager() {
    for (const pm of ["apt-get", "dnf", "yum", "pacman", "zypper", "apk"]) {
        if (findBin(pm)) { return pm; }
    }
    return null;
}

// Run a command with its output shown live (package installs print
// progress this way). Returns the exit code, or -1 on timeout.
function runLive(cmd, args, timeoutMs = 600000) {
    return new Promise((resolve) => {
        const child = spawn(cmd, args, {
            stdio: "inherit",
            env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" },
        });
        const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* already gone */ }
            resolve(-1);
        }, timeoutMs);
        child.on("error", () => { clearTimeout(timer); resolve(1); });
        child.on("close", (code) => { clearTimeout(timer); resolve(code ?? 1); });
    });
}

// [cmd, args] with sudo in front when this user is not root.
function rootCmd(env, cmd, args) {
    if (env.isRoot || !env.hasSudo) { return [cmd, args]; }
    return ["sudo", [cmd, ...args]];
}

// TigerVNC + a desktop, per package manager. The apt list is the
// same one codespace-setup.sh uses; the others take the smallest
// working set (server + openbox) because their desktop package
// names differ.
const LINUX_VNC_PKGS = {
    "apt-get": ["tigervnc-standalone-server", "tigervnc-tools"],
    dnf: ["tigervnc-server"],
    yum: ["tigervnc-server"],
    pacman: ["tigervnc"],
    zypper: ["tigervnc"],
    apk: ["tigervnc"],
};
const LINUX_DESKTOP_PKGS = {
    "apt-get": ["xfce4-session", "xfwm4", "xfce4-panel", "xfce4-terminal", "dbus-x11", "openbox", "xterm"],
    dnf: ["openbox", "xterm"],
    yum: ["openbox", "xterm"],
    pacman: ["openbox", "xterm"],
    zypper: ["openbox", "xterm"],
    apk: ["openbox", "xterm"],
};

function hasDesktopSession() {
    for (const bin of ["startxfce4", "xfce4-session", "openbox-session", "openbox",
                       "gnome-session", "startplasma-x11", "mate-session", "xterm"]) {
        if (findBin(bin)) { return true; }
    }
    return false;
}

// True when apt already has a usable, recent package list, so
// `apt-get update` can be skipped.
function aptListsFresh(maxAgeMs = 6 * 60 * 60 * 1000) {
    try {
        const dir = "/var/lib/apt/lists";
        const now = Date.now();
        for (const name of fs.readdirSync(dir)) {
            if (!name.endsWith("_Packages")) { continue; }
            const stat = fs.statSync(path.join(dir, name));
            if (stat.size > 0 && now - stat.mtimeMs < maxAgeMs) { return true; }
        }
    } catch { /* no lists yet */ }
    return false;
}

async function installLinuxPackages(env, pkgs) {
    const pm = env.pkgManager;
    if (!pm) { return false; }
    if (pm === "apt-get" && !aptListUpdated) {
        // The package list only needs refreshing when it is stale:
        // on a machine whose lists are fresh, skip the update
        // entirely (a slow mirror can make it take many minutes).
        // When it does run, a failure is not fatal — the install
        // below still tries with whatever lists are already there.
        if (!aptListsFresh()) {
            out("Updating the package list (apt-get update) — this can take a minute...");
            const [cmd, args] = rootCmd(env, "apt-get", ["update"]);
            const code = await runLive(cmd, args, 180000);
            if (code !== 0) {
                out("Warning: apt-get update did not finish — continuing");
                out("with the package lists already on this computer.");
            }
        }
        aptListUpdated = true;
    }
    const installArgs = {
        "apt-get": ["install", "-y", "--no-install-recommends"],
        dnf: ["install", "-y"],
        yum: ["install", "-y"],
        pacman: ["-Sy", "--noconfirm"],
        zypper: ["--non-interactive", "install"],
        apk: ["add"],
    }[pm];
    if (!installArgs) { return false; }
    const [cmd, args] = rootCmd(env, pm, [...installArgs, ...pkgs]);
    return (await runLive(cmd, args)) === 0;
}

// ~/.vnc/xstartup — the same session choice codespace-setup.sh
// uses: XFCE when it is there, openbox next, xterm as a last resort
// (never a blank screen).
function writeVncXstartup() {
    const vncDir = path.join(HOME, ".vnc");
    fs.mkdirSync(vncDir, { recursive: true, mode: 0o700 });
    const file = path.join(vncDir, "xstartup");
    const content = [
        "#!/bin/sh",
        "# Written by `xlight` auto-setup. Starts the desktop for the VNC server.",
        "unset SESSION_MANAGER",
        "unset DBUS_SESSION_BUS_ADDRESS",
        "if command -v startxfce4 >/dev/null 2>&1; then",
        "  exec startxfce4",
        "elif command -v openbox-session >/dev/null 2>&1; then",
        "  exec openbox-session",
        "elif command -v openbox >/dev/null 2>&1; then",
        "  exec openbox",
        "elif command -v xterm >/dev/null 2>&1; then",
        "  xterm &",
        "  exec /bin/sh",
        "else",
        "  exec sleep infinity",
        "fi",
        "",
    ].join("\n");
    fs.writeFileSync(file, content, { mode: 0o755 });
    try { fs.chmodSync(file, 0o755); } catch { /* best effort */ }
}

// Linux (and Codespaces): install TigerVNC + a desktop when they are
// missing, write ~/.vnc/xstartup, set the password when one was
// given, and start the server. Returns { host, port } or null.
async function setupLinuxVnc(env, { vncHost, vncPort, noPassword, password }) {
    if (!env.pkgManager && !findBin("vncserver")) {
        err("No supported package manager found (looked for apt-get, dnf,");
        err("yum, pacman, zypper, apk), so xlight cannot install a VNC");
        err("server by itself. Install TigerVNC by hand, then run `xlight` again.");
        return null;
    }
    if (!findBin("vncserver") || (password && !findBin("vncpasswd"))) {
        const pkgs = LINUX_VNC_PKGS[env.pkgManager] || [];
        out("Installing the VNC server (" + pkgs.join(" ") + ")...");
        if (!(await installLinuxPackages(env, pkgs)) || !findBin("vncserver")) {
            err("The VNC server could not be installed. Install TigerVNC");
            err("by hand, then run `xlight` again.");
            return null;
        }
        out("VNC server installed.");
    }
    if (!hasDesktopSession()) {
        const pkgs = LINUX_DESKTOP_PKGS[env.pkgManager] || [];
        out("Installing a small desktop (" + pkgs.join(" ") + ")...");
        if (!(await installLinuxPackages(env, pkgs)) || !hasDesktopSession()) {
            out("The desktop install did not leave a session behind —");
            out("trying openbox on its own...");
            if (!(await installLinuxPackages(env, ["openbox"])) || !hasDesktopSession()) {
                err("No desktop could be installed, so the VNC screen would");
                err("be blank. Install XFCE or openbox by hand, then run `xlight` again.");
                return null;
            }
        }
        out("Desktop installed.");
    }
    writeVncXstartup();
    if (password) {
        if (!findBin("vncpasswd")) {
            err("vncpasswd is missing, so the password cannot be applied.");
            return null;
        }
        if (!(await setVncPassword(password))) {
            err("Could not set the VNC password with vncpasswd.");
            return null;
        }
    }
    // A stale :1 that is listed but never answers RFB would make the
    // start below fail — clear it first.
    try {
        const list = await execCapture("vncserver", ["-list"], { timeout: 10000 });
        if (list.stdout.includes(":" + vncDisplay(vncPort))) {
            await execCapture("vncserver", ["-kill", ":" + vncDisplay(vncPort)], { timeout: 15000 });
            await sleep(1000);
        }
    } catch { /* best effort */ }
    out("Starting the VNC server on :" + vncDisplay(vncPort) + "...");
    if (!(await startVncServer(vncHost, vncPort, noPassword))) {
        err("The VNC server did not start. See the message above.");
        return null;
    }
    out("VNC server is up on " + vncHost + ":" + vncPort + ".");
    return { host: vncHost, port: vncPort };
}

// Windows: download the TightVNC installer, install it silently as
// a service, and start it. TightVNC serves the main screen on port
// 5900. UNTESTED — written from TightVNC's documented silent-install
// flags (msiexec /quiet ADDLOCAL=Server SERVER_REGISTER_AS_SERVICE=1
// SET_USEVNCAUTHENTICATION=1 VALUE_OF_USEVNCAUTHENTICATION=1
// SET_PASSWORD=1 VALUE_OF_PASSWORD=...); no Windows machine was
// available to run it on.
const TIGHTVNC_MSI_64 = "https://www.tightvnc.com/download/2.8.81/tightvnc-2.8.81-gpl-setup-64bit.msi";
const TIGHTVNC_MSI_32 = "https://www.tightvnc.com/download/2.8.81/tightvnc-2.8.81-gpl-setup-32bit.msi";

function downloadFile(url, dest, redirects = 5) {
    return new Promise((resolve) => {
        const lib = url.startsWith("https:") ? https : http;
        const req = lib.get(url, { timeout: 60000 }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                downloadFile(res.headers.location, dest, redirects - 1).then(resolve);
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                resolve(false);
                return;
            }
            const file = fs.createWriteStream(dest);
            res.pipe(file);
            file.on("finish", () => { file.close(); resolve(true); });
            file.on("error", () => resolve(false));
        });
        req.on("timeout", () => { req.destroy(); resolve(false); });
        req.on("error", () => resolve(false));
    });
}

function isWindowsAdmin() {
    // `net session` only succeeds for administrators.
    try {
        execFileSync("net", ["session"], { timeout: 10000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return true;
    } catch {
        return false;
    }
}

function findTightVncServer() {
    const dirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
        .filter(Boolean);
    for (const dir of dirs) {
        const exe = path.join(dir, "TightVNC", "tvnserver.exe");
        if (fs.existsSync(exe)) { return exe; }
    }
    return null;
}

async function setupWindowsVnc({ noPassword, password }) {
    if (!isWindowsAdmin()) {
        err("Setting up TightVNC needs an administrator terminal.");
        err("Right-click the terminal, choose \"Run as administrator\",");
        err("then run `xlight` again.");
        return null;
    }
    let serverExe = findTightVncServer();
    if (!serverExe) {
        const url = process.arch === "x64" ? TIGHTVNC_MSI_64 : TIGHTVNC_MSI_32;
        const msi = path.join(CACHE_DIR, "tightvnc-setup.msi");
        fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
        out("Downloading TightVNC...");
        if (!(await downloadFile(url, msi))) {
            err("Could not download the TightVNC installer. Check the");
            err("network, or install TightVNC by hand from tightvnc.com.");
            return null;
        }
        out("Installing TightVNC silently (as a Windows service)...");
        const props = ["ADDLOCAL=Server", "SERVER_REGISTER_AS_SERVICE=1",
                       "SERVER_ADD_FIREWALL_EXCEPTION=1", "SET_USEVNCAUTHENTICATION=1",
                       "VALUE_OF_USEVNCAUTHENTICATION=" + (noPassword ? "0" : "1")];
        if (!noPassword) {
            // The password travels on the msiexec command line — that
            // is how TightVNC's own silent install documents it. It
            // is never printed or logged by xlight.
            props.push("SET_PASSWORD=1", "VALUE_OF_PASSWORD=" + password);
        }
        const code = await runLive("msiexec", ["/i", msi, "/quiet", "/norestart", ...props], 300000);
        try { fs.unlinkSync(msi); } catch { /* best effort */ }
        if (code !== 0) {
            err("The TightVNC install failed (msiexec exit " + code + ").");
            err("Install TightVNC by hand from tightvnc.com, then run `xlight` again.");
            return null;
        }
        serverExe = findTightVncServer();
    } else {
        out("TightVNC is already installed — using it.");
    }
    if (!serverExe) {
        err("TightVNC installed, but tvnserver.exe was not found where expected.");
        return null;
    }
    out("Starting the TightVNC service...");
    await execCapture(serverExe, ["-install", "-silent"], { timeout: 60000 });
    await execCapture(serverExe, ["-start", "-silent"], { timeout: 60000 });
    // TightVNC serves the main screen on 5900.
    if (await waitForTcp("127.0.0.1", 5900, 20000)) {
        out("VNC server is up on 127.0.0.1:5900.");
        return { host: "127.0.0.1", port: 5900 };
    }
    err("TightVNC did not start answering on port 5900.");
    return null;
}

// macOS: enable the built-in Screen Sharing server with Apple's
// kickstart tool. It serves the main screen on port 5900 and always
// needs a VNC password (legacy VNC passwords are at most 8
// characters). UNTESTED — written from Apple's documented kickstart
// flags; no Mac was available to run it on.
const MAC_KICKSTART = "/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart";

async function setupMacVnc({ password }) {
    if (!password) {
        err("macOS Screen Sharing always needs a VNC password, so it");
        err("cannot start without one. Use option 1, 2 or 4 instead.");
        return null;
    }
    if (!fs.existsSync(MAC_KICKSTART)) {
        err("The macOS Remote Management tool (kickstart) was not found.");
        err("Enable Screen Sharing once in System Settings → General →");
        err("Sharing, then run `xlight` again.");
        return null;
    }
    // Legacy VNC passwords are at most 8 characters.
    let macPassword = password;
    if (macPassword.length > 8) {
        macPassword = macPassword.slice(0, 8);
        out("Note: macOS VNC passwords are at most 8 characters —");
        out("using the first 8. The saved password was updated to match.");
        const cfg = loadConfig();
        cfg.vncPassword = macPassword;
        saveConfig(cfg);
    }
    out("Enabling macOS Screen Sharing (needs administrator rights)...");
    const prefix = typeof process.getuid === "function" && process.getuid() === 0 ? [] : ["sudo"];
    const args = [...prefix, MAC_KICKSTART, "-activate", "-configure", "-access", "-on",
                  "-clientopts", "-setvnclegacy", "-vnclegacy", "yes",
                  "-clientopts", "-setvncpw", "-vncpw", macPassword,
                  "-restart", "-agent", "-privs", "-all"];
    // The password travels on the kickstart command line — that is
    // how Apple's own examples pass it. It is never printed or
    // logged by xlight.
    const code = await runLive(args[0], args.slice(1), 120000);
    if (code !== 0) {
        err("kickstart failed (exit " + code + "). If it asked for an");
        err("administrator password, run `xlight` from an admin account.");
        return null;
    }
    if (await waitForTcp("127.0.0.1", 5900, 20000)) {
        out("VNC server is up on 127.0.0.1:5900.");
        return { host: "127.0.0.1", port: 5900 };
    }
    err("Screen Sharing did not start answering on port 5900.");
    return null;
}

// Detect the system, install + start a VNC server for it, and return
// where it listens ({ host, port }) — or null when it could not be
// set up. Runs automatically from startFlow unless --no-auto-setup.
async function ensureVncServer({ vncHost, vncPort, noPassword, password }) {
    const env = detectEnvironment();
    out("No VNC server found — setting one up automatically (" + env.label + ")...");
    let setup;
    if (env.platform === "windows") {
        setup = await setupWindowsVnc({ noPassword, password });
    } else if (env.platform === "macos") {
        setup = await setupMacVnc({ password });
    } else {
        setup = await setupLinuxVnc(env, { vncHost, vncPort, noPassword, password });
    }
    if (!setup) { return null; }
    if (noPassword) {
        // The server must really offer type 1 (None) — that is the
        // "no password" security type. Anything else means it still
        // wants a password.
        const types = await probeRfbSecurity(setup.host, setup.port);
        if (types !== null && types.includes(1)) { return setup; }
        if (types === null) {
            out("Warning: could not check whether the VNC server asks for a");
            out("password — continuing, the browser will ask if it does.");
            return setup;
        }
        if (types.length === 0 || types[0] === 0) {
            err("The VNC server is refusing connections right now");
            err("(TigerVNC briefly blocks a host after several quick");
            err("checks). Wait a minute and run `xlight` again.");
            return null;
        }
        err("The VNC server still asks for a password. Start it without");
        err("password auth first, or use option 1 / 2 / 4 instead.");
        return null;
    }
    return setup;
}

// ---------------------------------------------------------------- audio auto-setup
//
// v1.1.0 only set up the VNC server. A fresh Codespace then had no
// audio at all — no PulseAudio, no xlight_out sink, no audio server
// or proxy — and the gateway had no token routing, so the client's
// audio requests went to the VNC server and came back as RFB bytes
// instead of a WebM stream. The check-then-act below runs on every
// start: when the whole audio stack is already there it just starts
// what is not running; when anything is missing it installs + sets
// it up. Audio is best effort — a failure here warns and the start
// carries on without sound; it never fails the whole start.
// Linux only for now: Windows has no PulseAudio, and macOS needs a
// virtual audio device (BlackHole/Soundflower) — both are out of
// scope, and this says so plainly instead of pretending.

const LINUX_AUDIO_PKGS = {
    "apt-get": ["pulseaudio", "pulseaudio-utils", "ffmpeg", "python3-venv", "socat"],
    dnf: ["pulseaudio", "pulseaudio-utils", "ffmpeg", "socat"],
    yum: ["pulseaudio", "pulseaudio-utils", "socat"],
    pacman: ["pulseaudio", "pulseaudio-utils", "ffmpeg", "socat"],
    zypper: ["pulseaudio", "pulseaudio-utils", "ffmpeg", "socat"],
    apk: ["pulseaudio", "pulseaudio-utils", "ffmpeg", "socat"],
};

async function pactlOk() {
    const res = await execCapture("pactl", ["info"], { timeout: 10000 });
    return res.code === 0;
}

async function sinkExists() {
    const res = await execCapture("pactl", ["list", "sinks", "short"], { timeout: 10000 });
    return res.code === 0 && res.stdout.split("\n").some(l => (l.split("\t")[1] || "").trim() === AUDIO_SINK);
}

async function defaultSinkIsOurs() {
    const res = await execCapture("pactl", ["get-default-sink"], { timeout: 10000 });
    return res.code === 0 && res.stdout.trim() === AUDIO_SINK;
}

// What of the audio stack is already there? Checked first, on
// every start — nothing is installed or restarted blindly.
async function checkAudioState() {
    return {
        pulse: await pactlOk(),
        sink: await sinkExists(),
        defaultSink: await defaultSinkIsOurs(),
        server: await tcpConnect("127.0.0.1", AUDIO_SERVER_PORT, 1000),
        proxy: await tcpConnect("127.0.0.1", AUDIO_PROXY_PORT, 1000),
    };
}

// Spawn a long-running helper, detached, logging to the logs dir.
// Returns the child process (pid may be undefined when the spawn
// itself failed — the caller checks by waiting for the port).
function spawnHelper(name, cmd, args, opts = {}) {
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
        const logFd = fs.openSync(path.join(LOG_DIR, name + ".log"), "a");
        const child = spawn(cmd, args, {
            detached: true,
            stdio: ["ignore", logFd, logFd],
            env: opts.env ? { ...process.env, ...opts.env } : process.env,
        });
        child.on("error", () => { /* the wait below reports it */ });
        child.unref();
        return child;
    } catch { return null; }
}

// Token routing for the gateway: the browser's ?token=audio and
// ?token=audio-signal must reach the audio processes, and ?token=vnc
// the VNC server. Without this file the gateway sends everything to
// the VNC server.
function writeTokenFile(vncHost, vncPort, includeSignal) {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const lines = ["audio: 127.0.0.1:" + AUDIO_PROXY_PORT];
    if (includeSignal) { lines.push("audio-signal: 127.0.0.1:" + AUDIO_SERVER_PORT); }
    lines.push("vnc: " + vncHost + ":" + vncPort);
    fs.writeFileSync(TOKEN_FILE, lines.join("\n") + "\n");
    return TOKEN_FILE;
}

// Check first, then install/start only what is missing. Returns
// { audioReady, serverUp, audioServerPid, audioProxyPid } — the pids
// are only the processes this run started, so `xlight stop` knows
// what is its to stop.
async function ensureAudioStack(env) {
    const none = { audioReady: false, serverUp: false, audioServerPid: null, audioProxyPid: null };
    if (!IS_LINUX) {
        out("Note: automatic audio setup is Linux-only for now — on " +
            (env.platform === "windows" ? "Windows" : "macOS") +
            " sound needs a virtual audio device set up by hand.");
        return none;
    }
    const state = await checkAudioState();
    if (state.pulse && state.sink && state.defaultSink && state.server && state.proxy) {
        out("Audio stack already present (PulseAudio + " + AUDIO_SINK + " + audio server/proxy).");
        return { audioReady: true, serverUp: true, audioServerPid: null, audioProxyPid: null };
    }
    out("Setting up audio (PulseAudio + " + AUDIO_SINK + " + audio server/proxy)...");
    // 1. Packages for whatever is missing.
    if (!findBin("pulseaudio") || !findBin("pactl") || !findBin("ffmpeg") ||
        !findBin("socat") || !findBin("python3")) {
        if (!env.pkgManager) {
            out("Warning: no supported package manager, so audio cannot");
            out("be installed — install pulseaudio, ffmpeg, python3-venv");
            out("and socat by hand. Continuing without sound.");
            return none;
        }
        const pkgs = LINUX_AUDIO_PKGS[env.pkgManager] || [];
        out("Installing audio packages (" + pkgs.join(" ") + ")...");
        if (!(await installLinuxPackages(env, pkgs))) {
            out("Warning: the audio package install did not finish —");
            out("continuing with whatever is already there.");
        }
    }
    // 2. PulseAudio daemon + the null sink as the default sink.
    if (!(await pactlOk())) {
        await execCapture("pulseaudio", ["--start", "--exit-idle-time=-1"], { timeout: 15000 });
        if (!(await pactlOk())) {
            out("Warning: PulseAudio is not answering — audio will not work.");
            return none;
        }
    }
    if (!(await sinkExists())) {
        await execCapture("pactl", ["load-module", "module-null-sink",
                                    "sink_name=" + AUDIO_SINK, "sink_properties=device.description=xLight_Audio"],
                          { timeout: 10000 });
        if (!(await sinkExists())) {
            out("Warning: could not create the " + AUDIO_SINK + " sink.");
            return none;
        }
    }
    await execCapture("pactl", ["set-default-sink", AUDIO_SINK], { timeout: 10000 });
    // Apps that started before PulseAudio existed (a browser, for
    // example) are still on their old output — move them onto the
    // capture sink so their sound reaches the browser too.
    try {
        const list = await execCapture("pactl", ["list", "sink-inputs", "short"], { timeout: 10000 });
        for (const line of list.stdout.split("\n")) {
            const id = (line.split("\t")[0] || "").trim();
            if (/^\d+$/.test(id)) {
                await execCapture("pactl", ["move-sink-input", id, AUDIO_SINK], { timeout: 5000 });
            }
        }
    } catch { /* best effort */ }
    // 3. Python environment for the audio (WebRTC) server: a venv
    // first, a plain --target directory when venvs are unavailable.
    let serverPython = null;
    let serverEnv = null;
    const venvPython = path.join(AUDIO_VENV_DIR, "bin", "python");
    if (fs.existsSync(venvPython)) {
        serverPython = venvPython;
    } else {
        const mk = await execCapture("python3", ["-m", "venv", AUDIO_VENV_DIR], { timeout: 120000 });
        if (mk.code === 0 && fs.existsSync(venvPython)) {
            const inst = await execCapture(path.join(AUDIO_VENV_DIR, "bin", "pip"),
                                           ["install", "-q", "--upgrade", "pip", "aiortc==1.17.0"], { timeout: 300000 });
            if (inst.code === 0) { serverPython = venvPython; }
        }
        if (!serverPython) {
            out("Note: could not make a virtualenv — installing the");
            out("audio packages into " + AUDIO_LIB_DIR + " instead...");
            const inst = await execCapture("python3", ["-m", "pip", "install", "-q",
                                                       "--target", AUDIO_LIB_DIR, "aiortc==1.17.0"], { timeout: 300000 });
            if (inst.code === 0) {
                serverPython = "python3";
                serverEnv = { PYTHONPATH: AUDIO_LIB_DIR };
            }
        }
    }
    // 4. Start the audio server (WebRTC, 5712) and proxy (WebSocket, 5711).
    let audioServerPid = null;
    let audioProxyPid = null;
    if (!(await tcpConnect("127.0.0.1", AUDIO_SERVER_PORT, 1000))) {
        if (serverPython) {
            const child = spawnHelper("audio-server", serverPython,
                                      [path.join(PKG_DIR, "host", "audio-server.py"),
                                       "--monitor", AUDIO_SINK + ".monitor", "--port", String(AUDIO_SERVER_PORT), "--stun", ""],
                                      { env: serverEnv });
            if (child && child.pid && (await waitForTcp("127.0.0.1", AUDIO_SERVER_PORT, 20000))) {
                audioServerPid = child.pid;
            } else {
                out("Warning: the audio server did not start — WebRTC");
                out("audio will not work; the WebSocket fallback still can.");
            }
        } else {
            out("Warning: no Python environment for the audio server —");
            out("WebRTC audio will not work; the WebSocket fallback still can.");
        }
    }
    if (!(await tcpConnect("127.0.0.1", AUDIO_PROXY_PORT, 1000))) {
        const proxyScript = path.join(PKG_DIR, "host", "audio-proxy.sh");
        if (!fs.existsSync(proxyScript)) {
            out("Warning: host/audio-proxy.sh is missing from this install.");
        } else if (!findBin("socat") || !findBin("ffmpeg")) {
            out("Warning: socat/ffmpeg are missing, so the audio proxy cannot run.");
        } else {
            const child = spawnHelper("audio-proxy", "bash",
                                      [proxyScript, "--monitor", AUDIO_SINK + ".monitor", "--port", String(AUDIO_PROXY_PORT)],
                                      { env: { XLIGHT_AUDIO_ENCODER: "ffmpeg" } });
            if (child && child.pid && (await waitForTcp("127.0.0.1", AUDIO_PROXY_PORT, 20000))) {
                audioProxyPid = child.pid;
            } else {
                out("Warning: the audio proxy did not start.");
            }
        }
    }
    const serverUp = await tcpConnect("127.0.0.1", AUDIO_SERVER_PORT, 1000);
    const proxyUp = await tcpConnect("127.0.0.1", AUDIO_PROXY_PORT, 1000);
    if (!proxyUp) {
        out("Warning: audio is not ready (the audio proxy is not listening).");
        return { audioReady: false, serverUp, audioServerPid, audioProxyPid };
    }
    out("Audio ready (PulseAudio + " + AUDIO_SINK + " + audio server/proxy).");
    return { audioReady: true, serverUp, audioServerPid, audioProxyPid };
}

// Send one masked frame on an open WebSocket. It MUST be a binary
// frame: websockify closes the connection on text frames
// ("Unsupported: Text frames are not supported") — the same reason
// app/audio.js sends its handshake as binary frames.
function sendWsBinary(sock, text) {
    const payload = Buffer.from(text, "utf8");
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) { masked[i] = payload[i] ^ mask[i % 4]; }
    let header;
    if (payload.length < 126) {
        header = Buffer.from([0x82, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x82;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
    } else {
        return; // the audio handshake is tiny; never happens
    }
    try { sock.write(Buffer.concat([header, mask, masked])); } catch { /* socket gone */ }
}

// Does the gateway on proxyPort route ?token=audio to the audio
// proxy? Handshakes a WebSocket, sends the audio handshake, and
// looks for a WebM header. Returns "ok" (WebM seen), "rfb" (the
// gateway sent VNC bytes — no token routing), or "unknown" (no
// answer, closed, anything else).
async function probeTokenRouting(proxyPort, timeoutMs = 8000) {
    return new Promise((resolve) => {
        let finished = false;
        const done = (result) => {
            if (finished) { return; }
            finished = true;
            clearTimeout(timer);
            try { sock.destroy(); } catch { /* gone */ }
            resolve(result);
        };
        const key = Buffer.from("xlight-probe-" + Date.now()).toString("base64");
        const sock = net.connect(proxyPort, "127.0.0.1");
        const timer = setTimeout(() => done("unknown"), timeoutMs);
        let buf = Buffer.alloc(0);
        let upgraded = false;
        let handshakeSent = false;
        sock.on("connect", () => {
            sock.write(
                "GET /websockify?token=audio HTTP/1.1\r\n" +
                "Host: 127.0.0.1:" + proxyPort + "\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Key: " + key + "\r\n" +
                "Sec-WebSocket-Version: 13\r\n\r\n");
        });
        sock.on("data", (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (!upgraded) {
                const idx = buf.indexOf("\r\n\r\n");
                if (idx === -1) { return; }
                if (!buf.subarray(0, idx).toString("ascii").includes("101")) { done("unknown"); return; }
                upgraded = true;
                buf = buf.subarray(idx + 4);
                // The audio proxy waits for our text handshake; the
                // VNC server talks first (its RFB banner). Give it a
                // moment before deciding which one answered.
                setTimeout(() => {
                    if (finished || handshakeSent) { return; }
                    handshakeSent = true;
                    // The RFB banner arrives inside a WebSocket frame,
                    // so "RFB" is not at the start of the buffer — the
                    // frame header comes first. Search anywhere.
                    if (buf.includes(Buffer.from("RFB"))) { done("rfb"); return; }
                    sendWsBinary(sock, "CD:opus\nBR:96000\nSR:48000\n\n");
                }, 500);
                return;
            }
            if (handshakeSent) {
                // Server frames are unmasked: look for the WebM magic.
                if (buf.includes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) { done("ok"); return; }
                // Same frame-header note as above: search, don't match
                // the start of the buffer.
                if (buf.includes(Buffer.from("RFB"))) { done("rfb"); return; }
            }
        });
        sock.on("error", () => done("unknown"));
        sock.on("close", () => done("unknown"));
    });
}

// PIDs of whatever listens on a TCP port (Linux only), via ss.
// A listening socket can have more than one owner: websockify
// forks a short-lived child per connection, and the child inherits
// the listen socket — so the ss line can list the real listener
// plus transient children. Killing only the first pid leaves the
// port open, so return every pid on the line.
async function findListenerPids(port) {
    if (IS_MAC) {
        const res = await execCapture("lsof", ["-tiTCP:" + port, "-sTCP:LISTEN"], { timeout: 10000 });
        if (res.code !== 0) { return []; }
        return res.stdout.split("\n").map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n));
    }
    if (!IS_LINUX) { return []; }
    const res = await execCapture("ss", ["-ltnp"], { timeout: 10000 });
    if (res.code !== 0) { return []; }
    const pids = [];
    for (const line of res.stdout.split("\n")) {
        if (!line.includes(":" + port + " ")) { continue; }
        for (const m of line.matchAll(/pid=(\d+)/g)) {
            const pid = parseInt(m[1], 10);
            if (!pids.includes(pid)) { pids.push(pid); }
        }
    }
    return pids;
}

// ---------------------------------------------------------------- browser ensure
//
// The page needs a browser on this computer. If one is already
// installed it is left alone; if none is, one is installed and
// made the default. Installing is best effort — it never fails
// the whole start. The Windows and macOS install paths are written
// from the vendors' documented commands; they could not be run on
// this Linux VM, so they are untested.

function findBrowser() {
    if (IS_WINDOWS) {
        for (const exe of ["chrome", "msedge", "firefox", "brave"]) {
            const found = findBin(exe);
            if (found) { return { name: exe, path: found }; }
        }
        const dirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LocalAppData]
            .filter(Boolean);
        const rels = [
            ["Google", "Chrome", "Application", "chrome.exe"],
            ["Mozilla Firefox", "firefox.exe"],
            ["Microsoft", "Edge", "Application", "msedge.exe"],
            ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
        ];
        for (const dir of dirs) {
            for (const rel of rels) {
                const p = path.join(dir, ...rel);
                if (fs.existsSync(p)) { return { name: path.basename(p, ".exe"), path: p }; }
            }
        }
        return null;
    }
    if (IS_MAC) {
        for (const app of ["Google Chrome", "Firefox", "Microsoft Edge", "Brave Browser", "Opera", "Chromium"]) {
            const p = "/Applications/" + app + ".app";
            if (fs.existsSync(p)) { return { name: app, path: p }; }
        }
        for (const name of ["google-chrome", "firefox", "chromium"]) {
            const found = findBin(name);
            if (found) { return { name, path: found }; }
        }
        return null;
    }
    for (const name of ["google-chrome-stable", "google-chrome", "chromium",
                        "chromium-browser", "firefox", "microsoft-edge", "brave-browser", "opera"]) {
        const found = findBin(name);
        if (found) { return { name, path: found }; }
    }
    for (const p of ["/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable",
                     "/usr/bin/chromium", "/snap/bin/chromium", "/usr/bin/firefox"]) {
        if (fs.existsSync(p)) { return { name: path.basename(p), path: p }; }
    }
    return null;
}

// Does the found browser really run? On Ubuntu the chromium
// package is only a snap stub, which exists but fails — presence
// in PATH is not enough.
async function browserRuns(browser) {
    if (!browser || !browser.path) { return false; }
    if (browser.path.endsWith(".app")) { return true; } // macOS app bundle
    const res = await execCapture(browser.path, ["--version"], { timeout: 15000 });
    return res.code === 0 && /\d+\.\d+/.test(res.stdout + res.stderr);
}

async function installBrowser(env) {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    if (env.platform === "windows") {
        const winget = findBin("winget");
        if (winget) {
            out("Installing Google Chrome (winget)...");
            const code = await runLive("winget", ["install", "--id", "Google.Chrome", "-e", "--silent",
                                                  "--accept-source-agreements", "--accept-package-agreements"], 600000);
            if (code === 0 && findBrowser()) { return true; }
        }
        out("Downloading Google Chrome...");
        const exe = path.join(CACHE_DIR, "chrome_installer.exe");
        if (await downloadFile("https://dl.google.com/chrome/install/latest/chrome_installer.exe", exe)) {
            const code = await runLive(exe, ["/silent", "/install"], 600000);
            if (code === 0 && findBrowser()) { return true; }
        }
        return false;
    }
    if (env.platform === "macos") {
        const brew = findBin("brew");
        if (brew) {
            out("Installing Google Chrome (Homebrew)...");
            const code = await runLive("brew", ["install", "--cask", "google-chrome"], 600000);
            if (code === 0 && findBrowser()) { return true; }
        }
        out("Downloading Google Chrome...");
        const dmg = path.join(CACHE_DIR, "googlechrome.dmg");
        if (await downloadFile("https://dl.google.com/chrome/mac/stable/GGRO/googlechrome.dmg", dmg)) {
            await execCapture("hdiutil", ["attach", dmg, "-nobrowse", "-quiet"], { timeout: 120000 });
            const app = "/Volumes/Google Chrome/Google Chrome.app";
            if (fs.existsSync(app)) {
                const cp = await execCapture("cp", ["-R", app, "/Applications/Google Chrome.app"], { timeout: 120000 });
                await execCapture("hdiutil", ["detach", "/Volumes/Google Chrome", "-quiet"], { timeout: 60000 });
                if (cp.code === 0 && findBrowser()) { return true; }
            }
        }
        return false;
    }
    // Linux: Google Chrome from Google's own package first, Chromium
    // from the package manager as the fallback.
    const pm = env.pkgManager;
    if (pm === "apt-get" || pm === "dnf" || pm === "yum") {
        const url = pm === "apt-get"
            ? "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
            : "https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm";
        const file = path.join(CACHE_DIR, pm === "apt-get"
            ? "google-chrome-stable_current_amd64.deb" : "google-chrome-stable_current_x86_64.rpm");
        out("Downloading Google Chrome...");
        if (await downloadFile(url, file)) {
            out("Installing Google Chrome...");
            if (await installLinuxPackages(env, [file])) {
                const found = findBrowser();
                if (found && (await browserRuns(found))) { return true; }
            }
        }
    }
    if (pm) {
        out("Installing Chromium (" + pm + ")...");
        if (await installLinuxPackages(env, ["chromium"])) {
            const found = findBrowser();
            if (found && (await browserRuns(found))) { return true; }
        }
    }
    return false;
}

// Best effort only on Linux: setting the default on Windows/macOS
// needs the user's own choice in Settings, so it is not attempted.
async function setDefaultBrowser(name) {
    if (!IS_LINUX) { return false; }
    const xdg = findBin("xdg-settings");
    if (!xdg) { return false; }
    const desktop = name.includes("chrome") ? "google-chrome.desktop"
        : name.includes("chromium") ? "chromium.desktop"
            : name.includes("firefox") ? "firefox.desktop"
                : name.includes("edge") ? "microsoft-edge.desktop" : null;
    if (!desktop) { return false; }
    const res = await execCapture("xdg-settings", ["set", "default-web-browser", desktop], { timeout: 15000 });
    return res.code === 0;
}

async function ensureBrowser(env) {
    const found = findBrowser();
    if (found) {
        if (await browserRuns(found)) {
            out("Browser found: " + found.name + " — leaving it alone.");
            return found;
        }
        out("Found " + found.name + " but it does not run — installing a working one...");
    } else {
        out("No browser found on this computer — installing one...");
    }
    if (await installBrowser(env)) {
        const installed = findBrowser();
        if (installed) {
            out("Browser installed: " + installed.name + ".");
            if (await setDefaultBrowser(installed.name)) {
                out("Set as the default browser.");
            } else {
                out("Note: could not set it as the default browser —");
                out("open the link in it yourself the first time.");
            }
            return installed;
        }
    }
    out("Warning: no browser could be installed — open the printed");
    out("link in any browser yourself.");
    return null;
}

// ---------------------------------------------------------------- tunl service

function tunlBase() {
    return "http://127.0.0.1:" + DEFAULT_TUNL_PORT;
}

// Compare dotted versions numerically, segment by segment:
// cmpVersion("0.1.2", "0.1.10") is negative, "0.1.2" vs "0.1.2" is 0.
function cmpVersion(a, b) {
    const pa = String(a || "").split(".").map(s => parseInt(s, 10) || 0);
    const pb = String(b || "").split(".").map(s => parseInt(s, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d !== 0) { return d; }
    }
    return 0;
}

// The tunl-cli version nested under host/node_modules — the copy the
// tunl service actually loads (via the SDK), not the global one.
// "" when it is missing or unreadable.
function nestedTunlCliVersion(hostDir) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(hostDir, "node_modules", "@urmatetech", "tunl-cli", "package.json"), "utf8"));
        return typeof pkg.version === "string" ? pkg.version : "";
    } catch { return ""; }
}

// The tunl-cli version the RUNNING tunl service reports for itself
// (via /api/tunl/status). "" when the service predates the version
// field, or the status call fails — both mean "stale".
async function runningTunlCliVersion() {
    try {
        const res = await httpJson(tunlBase() + "/api/tunl/status", { timeoutMs: 5000 });
        if (res.status === 200 && res.body && typeof res.body.tunlCliVersion === "string") {
            return res.body.tunlCliVersion;
        }
    } catch { /* service down, or too old to answer */ }
    return "";
}

// Stop the tunl service listening on the tunl port, if any. Returns
// true when nothing is listening there afterwards.
async function stopTunlServiceListeners() {
    const pids = await findListenerPids(DEFAULT_TUNL_PORT);
    for (const pid of pids) {
        await killPid(pid, 5000);
    }
    // A fork child can hold the listen socket for a moment after
    // the listener dies; give the port a short time to close.
    let stillOpen = await tcpConnect("127.0.0.1", DEFAULT_TUNL_PORT, 1000);
    for (let i = 0; i < 6 && stillOpen; i++) {
        await sleep(500);
        stillOpen = await tcpConnect("127.0.0.1", DEFAULT_TUNL_PORT, 1000);
    }
    return !stillOpen;
}

// Start the tunl companion service (host/tunl-server.mjs) in the
// background if it is not already answering. Returns { pid } when
// this run started it, or { pid: null } when it was already running.
// A running service is reused only when the tunl helper it runs is
// new enough to forward websockets (tunl-cli 0.1.2+); an older one
// is stopped and replaced, never reused blindly.
async function ensureTunlService(background) {
    const healthUrl = tunlBase() + "/api/tunl/health";
    const hostDir = path.join(PKG_DIR, "host");
    const serverFile = path.join(hostDir, "tunl-server.mjs");
    try {
        const res = await httpJson(healthUrl, { timeoutMs: 2000 });
        if (res.status === 200 && res.body && res.body.ok) {
            // A service is already answering. Reuse it only when the
            // helper it runs can forward websockets — an older one
            // silently drops the edge's ws.open frames, so a Connect
            // through tunl hangs until the edge's 60s timeout fires.
            const running = await runningTunlCliVersion();
            if (running && cmpVersion(running, TUNL_MIN_CLI_VERSION) >= 0) {
                return { pid: null };
            }
            out("The running tunl helper is outdated" +
                (running ? " (tunl-cli " + running + ")" : "") +
                " — restarting it with the new one...");
            if (!(await stopTunlServiceListeners())) {
                err("Could not stop the old tunl helper on port " + DEFAULT_TUNL_PORT + ".");
                err("Stop it by hand, then run `xlight` again.");
                return null;
            }
            // Fall through: install check below, then start fresh.
        }
    } catch { /* not running yet */ }

    if (!fs.existsSync(serverFile)) {
        err("The tunl helper is missing from this install (" + serverFile + ").");
        return null;
    }
    // The SDK lives in host/node_modules. A global npm install does
    // not carry it, so install it once on first use — and reinstall
    // whenever the nested tunl-cli is older than the version that
    // forwards websockets. Existence alone is not enough: a stale
    // nested copy is exactly what hung tunl Connects.
    const nestedVersion = nestedTunlCliVersion(hostDir);
    if (!fs.existsSync(path.join(hostDir, "node_modules", "@urmatetech", "tunl-sdk")) ||
        !nestedVersion || cmpVersion(nestedVersion, TUNL_MIN_CLI_VERSION) < 0) {
        out("Installing the tunl helper" +
            (nestedVersion ? " (upgrading tunl-cli " + nestedVersion + " to " + TUNL_MIN_CLI_VERSION + " or newer)" : " (first use only)") +
            "...");
        const npm = findBin("npm");
        if (!npm) {
            err("npm is not installed, so the tunl helper cannot be set up.");
            err("Install Node.js 20+ and run: cd " + hostDir + " && npm i");
            return null;
        }
        const res = await execCapture(npm, ["install", "--prefix", hostDir, "--no-audit", "--no-fund"], { timeout: 180000 });
        const after = nestedTunlCliVersion(hostDir);
        if (res.code !== 0 || !fs.existsSync(path.join(hostDir, "node_modules", "@urmatetech", "tunl-sdk")) ||
            !after || cmpVersion(after, TUNL_MIN_CLI_VERSION) < 0) {
            err("Could not install the tunl helper. Try by hand:");
            err("  cd " + hostDir + " && npm i");
            return null;
        }
    }

    const logFile = path.join(LOG_DIR, "tunl-service.log");
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    const logFd = fs.openSync(logFile, "a");
    const env = {
        ...process.env,
        XLIGHT_TUNL_PORT: String(DEFAULT_TUNL_PORT),
        XLIGHT_VNC_PORT: String(globalThis.__xlightProxyPort || DEFAULT_PROXY_PORT),
    };
    const child = spawn(process.execPath, [serverFile], {
        cwd: hostDir,
        env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
    });
    child.unref();
    const up = await waitForHttp(healthUrl, 20000);
    if (!up) {
        err("The tunl helper did not start. See " + logFile);
        return null;
    }
    return { pid: child.pid };
}

async function tunlStatus() {
    try {
        const res = await httpJson(tunlBase() + "/api/tunl/status", { timeoutMs: 5000 });
        if (res.status === 200) { return res.body; }
    } catch { /* service down */ }
    return null;
}

// The two ways to log in to tunl, exactly as the user asked:
// (a) device-code login, (b) paste a token from the dashboard.
// Returns true when logged in afterwards.
async function tunlLoginFlow() {
    out("");
    out("Login with tunl to use it. Two ways:");
    out("  1. Device login — I show a code, you approve it in the browser");
    out("  2. Paste a token — make one at " + TUNL_TOKENS_URL);
    const choice = (await askLine("Choose 1 or 2: ")).trim();
    if (choice === "1") {
        let start;
        try {
            const res = await httpJson(tunlBase() + "/api/tunl/login", { method: "POST", timeoutMs: 15000 });
            if (res.status !== 200) {
                err("Could not start tunl login: " + (res.body.error || ("HTTP " + res.status)));
                return false;
            }
            start = res.body;
        } catch (e) {
            err("Could not start tunl login: " + e.message);
            return false;
        }
        out("");
        out("  To log in, open this link and enter the code:");
        out("");
        out("      " + start.verificationUriComplete);
        out("      Code: " + start.userCode);
        out("");
        out("Waiting for approval (up to 10 minutes, Ctrl+C to cancel)...");
        const deadline = Date.now() + 10 * 60 * 1000;
        while (Date.now() < deadline) {
            await sleep(3000);
            let st;
            try {
                const res = await httpJson(tunlBase() + "/api/tunl/login/status", { timeoutMs: 5000 });
                st = res.body;
            } catch { continue; }
            if (!st) { continue; }
            if (st.done) {
                out("Logged in to tunl" + (st.email ? " as " + st.email : "") + ".");
                return true;
            }
            if (!st.pending) {
                err("tunl login did not complete" + (st.error ? " (" + st.error + ")" : "") + ".");
                return false;
            }
        }
        err("Login timed out. Run `xlight login-tunl` again.");
        return false;
    }
    if (choice === "2") {
        out("");
        out("Make a token after logging in at:");
        out("  " + TUNL_TOKENS_URL);
        const token = (await promptHidden("Paste your tunl token: ")).trim();
        if (!token) {
            err("No token pasted.");
            return false;
        }
        // Save it the way the tunl CLI does: ~/.urmate-tunnel/config.json,
        // keeping apiBase/controlUrl when they are already there.
        const existing = readJsonFile(TUNL_CONFIG_FILE, {});
        writeJsonFile(TUNL_CONFIG_FILE, {
            ...existing,
            apiBase: existing.apiBase || "https://urmate.tech",
            controlUrl: existing.controlUrl || "wss://edge.tunl.cloud/control",
            token,
        }, 0o600);
        const status = await tunlStatus();
        if (status && status.loggedIn) {
            out("Logged in to tunl as " + (status.name || status.email) + ".");
            return true;
        }
        err("That token did not work — check it at the dashboard and try again.");
        return false;
    }
    out("Please choose 1 or 2.");
    return tunlLoginFlow();
}

// Make sure tunl is logged in (service up + status + login when
// needed). Returns true when logged in.
async function ensureTunlLogin() {
    const status = await tunlStatus();
    if (status && status.loggedIn) {
        out("Logged in to tunl as " + (status.name || status.email) + ".");
        return true;
    }
    return tunlLoginFlow();
}

// ---------------------------------------------------------------- password

// Get the VNC password for options 2 and 4: reuse the saved one when
// there is one, otherwise prompt (hidden) and save it. Returns the
// password, or null when the user gives up.
async function ensureVncPassword(interactive) {
    const cfg = loadConfig();
    if (cfg.vncPassword) {
        if (!interactive) { return cfg.vncPassword; }
        const reuse = await askYesNo("Use the saved VNC password?", true);
        if (reuse) { return cfg.vncPassword; }
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
        const first = await promptHidden("VNC password kya rakhna hai? (hidden, min 1 char): ");
        if (!first) {
            out("Password cannot be empty.");
            continue;
        }
        const second = await promptHidden("Password dobara likho: ");
        if (first !== second) {
            out("Passwords do not match. Try again.");
            continue;
        }
        const next = loadConfig();
        next.vncPassword = first;
        saveConfig(next);
        return first;
    }
    err("Too many tries. No password set.");
    return null;
}

// ---------------------------------------------------------------- start

const MENU = [
    "1. Start xLight VNC",
    "2. Start xLight VNC with password",
    "3. Start xLight VNC without password",
    "4. Start xLight VNC with password + tunl",
    "5. Start xLight VNC without password + tunl",
    "6. Login tunl",
];

function modeFromFlags(flags) {
    return {
        password: !!flags.password,
        noPassword: !!flags.noPassword,
        tunl: !!flags.tunl,
    };
}

function modeArgs(mode) {
    const args = [];
    if (mode.password) { args.push("--password"); }
    if (mode.noPassword) { args.push("--no-password"); }
    if (mode.tunl) { args.push("--tunl"); }
    return args;
}

function modeLabel(mode) {
    if (mode.password && mode.tunl) { return "Start xLight VNC with password + tunl"; }
    if (mode.noPassword && mode.tunl) { return "Start xLight VNC without password + tunl"; }
    if (mode.password) { return "Start xLight VNC with password"; }
    if (mode.noPassword) { return "Start xLight VNC without password"; }
    return "Start xLight VNC";
}

async function startProxy(vncHost, vncPort, proxyPort, bind, background, tokenFile = null) {
    // Already serving? Reuse it instead of failing on a busy port.
    try {
        const res = await httpJson("http://127.0.0.1:" + proxyPort + "/xlight.html", { timeoutMs: 2000 });
        if (res.status === 200 && res.text.includes("<title>xLight VNC</title>")) {
            if (!tokenFile) {
                out("xLight VNC is already serving on port " + proxyPort + " — reusing it.");
                return { pid: null, external: true };
            }
            // With audio ready the gateway must route ?token=audio to
            // the audio proxy, not the VNC server — check before
            // reusing a proxy this run did not start.
            const routing = await probeTokenRouting(proxyPort);
            if (routing === "ok") {
                out("xLight VNC is already serving on port " + proxyPort + " — reusing it.");
                return { pid: null, external: true };
            }
            if (routing === "rfb") {
                out("The proxy on port " + proxyPort + " has no audio routing —");
                out("restarting it with token routing...");
                // Kill every owner of the port, not just the first
                // pid on the ss line (see findListenerPids).
                for (const pid of await findListenerPids(proxyPort)) {
                    await killPid(pid, 5000);
                }
                // A fork child can hold the listen socket for a
                // moment after the listener dies; give the port a
                // short time to close before concluding failure.
                let stillOpen = await tcpConnect("127.0.0.1", proxyPort, 1000);
                for (let i = 0; i < 6 && stillOpen; i++) {
                    await sleep(500);
                    stillOpen = await tcpConnect("127.0.0.1", proxyPort, 1000);
                }
                if (stillOpen) {
                    err("Could not stop the old proxy on port " + proxyPort + ".");
                    err("Audio will not work until it is restarted by hand.");
                    return { pid: null, external: true };
                }
                // Fall through and start a fresh one below.
            } else {
                out("Warning: could not check the proxy's audio routing —");
                out("reusing it as it is; audio may not work.");
                return { pid: null, external: true };
            }
        }
    } catch { /* nothing there yet */ }

    const proxyScript = path.join(PKG_DIR, "utils", "novnc_proxy");
    if (!fs.existsSync(proxyScript)) {
        err("Cannot find utils/novnc_proxy in this install (" + PKG_DIR + ").");
        return null;
    }
    if (!findBin("python3") && !findBin("python")) {
        err("Python 3 is not installed. Install it, then run `xlight` again.");
        return null;
    }
    try {
        const res = await execCapture(IS_WINDOWS ? "python" : "python3", ["-c", "import websockify"], { timeout: 15000 });
        if (res.code !== 0) {
            err("websockify is not installed. Install it first:");
            err("  pip install websockify");
            return null;
        }
    } catch {
        err("Could not check for websockify. Install it first:");
        err("  pip install websockify");
        return null;
    }

    // With token routing the gateway takes only the listen address
    // (websockify rejects a default target alongside a token plugin);
    // without it the proxy forwards everything to the VNC server.
    const args = tokenFile
        ? ["--listen", bind + ":" + proxyPort, "--web", PKG_DIR,
           "--token-plugin", "TokenFile", "--token-source", tokenFile]
        : ["--vnc", vncHost + ":" + vncPort, "--listen", bind + ":" + proxyPort, "--web", PKG_DIR];
    let child;
    if (background) {
        fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
        const logFd = fs.openSync(path.join(LOG_DIR, "proxy.log"), "a");
        if (IS_WINDOWS) {
            child = spawn("python", ["-m", "websockify", "--web", PKG_DIR, bind + ":" + proxyPort, vncHost + ":" + vncPort], {
                detached: true, stdio: ["ignore", logFd, logFd],
            });
        } else {
            child = spawn(proxyScript, args, { detached: true, stdio: ["ignore", logFd, logFd] });
        }
        child.unref();
    } else {
        if (IS_WINDOWS) {
            child = spawn("python", ["-m", "websockify", "--web", PKG_DIR, bind + ":" + proxyPort, vncHost + ":" + vncPort], {
                stdio: "inherit",
            });
        } else {
            child = spawn(proxyScript, args, { stdio: "inherit" });
        }
    }
    child.on("error", () => { /* handled by the wait below */ });
    const up = await waitForHttp("http://127.0.0.1:" + proxyPort + "/xlight.html", 20000);
    if (!up) {
        err("The xLight proxy did not start on port " + proxyPort + ".");
        if (background) { err("See " + path.join(LOG_DIR, "proxy.log")); }
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
        return null;
    }
    if (tokenFile) {
        const routing = await probeTokenRouting(proxyPort);
        if (routing === "rfb") {
            err("Warning: the proxy is serving, but audio requests still");
            err("reach the VNC server — audio will not work. Run `xlight stop`");
            err("and start again, or check " + path.join(LOG_DIR, "proxy.log"));
        } else if (routing === "unknown") {
            out("Note: could not verify the proxy's audio routing —");
            out("if audio stays silent, run `xlight stop` and start again.");
        }
    }
    return { pid: child.pid, external: false, child };
}

async function startFlow(mode, opts) {
    const interactive = isInteractive();
    let vncHost = opts.vncHost;
    let vncPort = opts.vncPort;
    const proxyPort = opts.proxyPort;
    const bind = opts.public ? "0.0.0.0" : "127.0.0.1";
    const background = opts.background;
    globalThis.__xlightProxyPort = proxyPort;

    // Already running? Do not start a second stack.
    const existing = readPidFile();
    if (existing && existing.proxyPort === proxyPort) {
        const alive = existing.proxyPid ? isPidAlive(existing.proxyPid) : false;
        const serving = await waitForHttp("http://127.0.0.1:" + proxyPort + "/xlight.html", 2000);
        if (alive || serving) {
            out("xLight VNC is already running.");
            printStatus(existing);
            return 0;
        }
        // Stale pid file — fall through and start fresh.
        try { fs.unlinkSync(PID_FILE); } catch { /* gone */ }
    }

    let vncPassword = null;
    let passwordApplied = false;

    // 1. Password first (options 2 and 4).
    if (mode.password) {
        vncPassword = await ensureVncPassword(interactive);
        if (vncPassword === null) { return 1; }
        if (findBin("vncpasswd")) {
            passwordApplied = await setVncPassword(vncPassword);
            if (!passwordApplied) {
                err("Could not set the VNC password with vncpasswd. Continuing anyway —");
                err("the browser will ask for the password the VNC server already has.");
            }
        } else if (opts.autoSetup) {
            out("Note: no password tool was found yet — the automatic");
            out("setup will apply this password when it installs the server.");
        } else {
            out("Note: set this same password in your VNC server as well");
            out("(for example TightVNC settings on Windows) — xLight VNC");
            out("itself does not store the screen password, the server does.");
        }
    }

    // 2. tunl login (options 4 and 5) — before the VNC stack starts.
    let tunlServicePid = null;
    let tunlServiceExternal = false;
    if (mode.tunl) {
        const svc = await ensureTunlService(background);
        if (!svc) { return 1; }
        tunlServicePid = svc.pid;
        tunlServiceExternal = svc.pid === null;
        const ok = await ensureTunlLogin();
        if (!ok) { return 1; }
    }

    // 3. VNC server: check, set one up automatically when missing
    //    (unless --no-auto-setup), restart when the password was just
    //    changed under a running server.
    const vncUp = await tcpConnect(vncHost, vncPort, 2000);
    if (!vncUp) {
        // Plain start (option 1) with no password set anywhere yet:
        // ask first, so the setup knows whether to use a password.
        let wantNoPassword = mode.noPassword;
        if (!mode.password && !mode.noPassword &&
            !fs.existsSync(path.join(HOME, ".vnc", "passwd"))) {
            if (interactive) {
                const setOne = await askYesNo("No VNC password is set yet. Set one now?", true);
                if (setOne) {
                    vncPassword = await ensureVncPassword(true);
                    if (vncPassword === null) { return 1; }
                    if (findBin("vncpasswd")) { await setVncPassword(vncPassword); }
                    mode.password = true;
                } else {
                    out("Starting the VNC server without a password — anyone on");
                    out("this computer can connect. Use option 2 to add one later.");
                    wantNoPassword = true;
                }
            } else {
                wantNoPassword = true;
            }
        }
        if (!opts.autoSetup) {
            err("No VNC server is running on " + vncHost + ":" + vncPort + ".");
            err("Start one first (on Windows: TightVNC), then run `xlight` again.");
            err("Tip: run without --no-auto-setup and xlight will set one up.");
            return 1;
        }
        const setup = await ensureVncServer({
            vncHost,
            vncPort,
            noPassword: wantNoPassword,
            password: mode.password ? vncPassword : null,
        });
        if (!setup) { return 1; }
        if (setup.port !== vncPort || setup.host !== vncHost) {
            out("Note: this system's VNC server listens on " +
                setup.host + ":" + setup.port + ",");
            out("so xlight will use that instead of " +
                vncHost + ":" + vncPort + ".");
        }
        vncHost = setup.host;
        vncPort = setup.port;
        if (!(await tcpConnect(vncHost, vncPort, 2000))) {
            err("The VNC server was set up but is not answering on " +
                vncHost + ":" + vncPort + ".");
            return 1;
        }
    } else {
        if (mode.noPassword) {
            // The server must really not ask for a password — check what
            // it offers instead of pretending.
            const types = await probeRfbSecurity(vncHost, vncPort);
            if (types !== null && !types.includes(1)) {
                if (types.length === 0 || types[0] === 0) {
                    err("The VNC server on " + vncHost + ":" + vncPort + " is refusing");
                    err("connections right now (TigerVNC briefly blocks a host");
                    err("after several quick checks). Wait a minute and run");
                    err("`xlight` again.");
                    return 1;
                }
                err("The VNC server on " + vncHost + ":" + vncPort + " still asks for");
                err("a password. Start it without password auth first, or use");
                err("option 1 / 2 / 4 instead. Not starting without a password.");
                return 1;
            }
            if (types === null) {
                out("Warning: could not check whether the VNC server asks for a");
                out("password — continuing, the browser will ask if it does.");
            }
        }
        if (mode.password && passwordApplied) {
            // The password was just changed under a running server:
            // TigerVNC only reads ~/.vnc/passwd at startup.
            out("Restarting the VNC server so the new password applies...");
            await stopVncServer(vncPort);
            if (!(await startVncServer(vncHost, vncPort, false))) { return 1; }
        }
    }

    if (mode.noPassword && !opts.public) {
        out("Warning: no-password mode — the proxy listens on 127.0.0.1 only,");
        out("so only this computer can connect. Never share it like this.");
    }

    // 3.5 Audio: check first, then install/start only what is
    // missing, and write the token routing for the gateway.
    // Never fails the start — without sound it just warns.
    let audio = { audioReady: false, serverUp: false, audioServerPid: null, audioProxyPid: null };
    let tokenFile = null;
    if (!opts.noAudio) {
        audio = await ensureAudioStack(detectEnvironment());
        if (audio.audioReady) { tokenFile = writeTokenFile(vncHost, vncPort, audio.serverUp); }
    }

    // 4. Proxy.
    const proxy = await startProxy(vncHost, vncPort, proxyPort, bind, background, tokenFile);
    if (!proxy) { return 1; }
    const localUrl = "http://" + (bind === "0.0.0.0" ? "localhost" : bind) + ":" + proxyPort + "/xlight.html";

    // 5. Tunnel (options 4 and 5) — the login is already done.
    //    Wait until the tunnel is really registered at the edge
    //    before printing the public URL (it 404s for the first few
    //    seconds otherwise).
    let publicUrl = null;
    let tunnelId = null;
    let tunnelReady = false;
    if (mode.tunl) {
        const started = await startTunnelWithRetry();
        if (!started) { return 1; }
        publicUrl = started.publicUrl;
        tunnelId = started.tunnelId;
        tunnelReady = await waitForTunnelReady(publicUrl);
    }

    // 6. Record everything, enable autostart, print, and go.
    const state = {
        version: 1,
        mode: modeLabel(mode),
        modeArgs: modeArgs(mode),
        vncTarget: vncHost + ":" + vncPort,
        proxyPid: proxy.pid,
        proxyExternal: proxy.external,
        proxyPort,
        localUrl,
        audioReady: audio.audioReady,
        audioServerPid: audio.audioServerPid,
        audioProxyPid: audio.audioProxyPid,
        tunlServicePid,
        tunlServiceExternal,
        tunlRunning: !!publicUrl,
        publicUrl,
        tunnelId,
        startedAt: new Date().toISOString(),
    };
    writePidFile(state);
    const cfg = loadConfig();
    cfg.lastMode = state.mode;
    cfg.lastModeArgs = state.modeArgs;
    cfg.lastProxyPort = proxyPort;
    cfg.lastVncTarget = state.vncTarget;
    saveConfig(cfg);
    const autostart = await enableAutostart(state);

    // A browser to open the link with: install one when none is
    // there, leave an installed one alone, and never crash when
    // there is nothing to open with (headless machine).
    let browserOpened = true;
    if (!opts.noBrowser) {
        await ensureBrowser(detectEnvironment());
        browserOpened = openBrowser(localUrl);
    }

    out("");
    out("Successfully done!");
    out("Local URL:   " + localUrl);
    if (publicUrl) {
        if (tunnelReady) {
            out("Public URL:  " + publicUrl);
        } else {
            out("Public URL:  " + publicUrl + " (still starting — give it a few");
            out("             seconds, then run `xlight --url` to see it live.)");
        }
    }
    if (!browserOpened) {
        out("  No browser could be opened from here — open the link");
        out("  above in your browser yourself.");
    }
    if (background) {
        out("  Stop it with:  xlight stop");
        out("  Check it with: xlight status");
    } else {
        out("  Press Ctrl+C to stop it.");
    }
    if (autostart.enabled) {
        out("  It will also start again on its own when this computer restarts");
        out("  (autostart is on — `xlight autostart off` to turn it off).");
    } else {
        out("  Autostart was not enabled (see above) — run `xlight autostart on`");
        out("  to try again, or start it by hand after a restart.");
    }

    if (!background) {
        // Foreground: stay until Ctrl+C / the proxy dies.
        // A never-resolving promise alone does NOT keep Node alive:
        // with an external proxy (no child) and detached audio
        // children the event loop is empty and the process would
        // exit right after the success message. Keep one timer.
        const keepAlive = setInterval(() => {}, 60 * 1000);
        let shuttingDown = false;
        const shutdown = async (signal) => {
            if (shuttingDown) { return; }
            shuttingDown = true;
            clearInterval(keepAlive);
            out("");
            out("Stopping xLight VNC (" + signal + ")...");
            await stopStack(state, true);
            process.exit(0);
        };
        process.on("SIGINT", () => shutdown("SIGINT"));
        process.on("SIGTERM", () => shutdown("SIGTERM"));
        if (proxy.child) {
            proxy.child.on("exit", async (code) => {
                if (shuttingDown) { return; }
                err("The xLight proxy stopped unexpectedly (exit " + code + ").");
                await stopStack(state, true);
                process.exit(1);
            });
        }
        await new Promise(() => { /* run until a signal arrives */ });
    }
    return 0;
}

async function startTunnelWithRetry() {
    try {
        const res = await httpJson(tunlBase() + "/api/tunl/start", { method: "POST", timeoutMs: 30000 });
        if (res.status === 200 && res.body && res.body.publicUrl) {
            return res.body;
        }
        if (res.status === 401) {
            out("tunl login expired — logging in again...");
            if (!(await ensureTunlLogin())) { return null; }
            const retry = await httpJson(tunlBase() + "/api/tunl/start", { method: "POST", timeoutMs: 30000 });
            if (retry.status === 200 && retry.body && retry.body.publicUrl) { return retry.body; }
        }
        err("Could not start the tunl tunnel: " + (res.body.error || ("HTTP " + res.status)));
        return null;
    } catch (e) {
        err("Could not start the tunl tunnel: " + e.message);
        return null;
    }
}

// Wait until the public link really answers: the tunl service
// reports the tunnel as running as soon as it is created, but the
// edge takes a few seconds to register it, and the link 404s until
// then. Polls the service status first, then the public URL itself.
async function waitForTunnelReady(publicUrl, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const st = await tunlStatus();
            if (st && st.running && st.publicUrl) {
                const res = await httpJson(publicUrl + "/", { timeoutMs: 5000 });
                if (res.status === 200) { return true; }
            }
        } catch { /* not ready yet */ }
        await sleep(1000);
    }
    return false;
}

// ---------------------------------------------------------------- url

// Show the active tunl URL (for when the user forgot it).
async function urlCommand() {
    const state = readPidFile();
    let publicUrl = (state && state.publicUrl) || null;
    let localUrl = (state && state.localUrl) || null;
    // Ask the live service too — it knows even when the pid file is
    // stale or the tunnel was started from the browser panel.
    const svc = await ensureTunlService(true);
    if (svc) {
        const st = await tunlStatus();
        if (st && st.running && st.publicUrl) { publicUrl = st.publicUrl; }
        if (!localUrl) {
            localUrl = "http://localhost:" + (state && state.proxyPort ? state.proxyPort : DEFAULT_PROXY_PORT);
        }
    }
    if (publicUrl) {
        out("Public URL: " + publicUrl);
        out("Local URL:  " + (localUrl || ("http://localhost:" + DEFAULT_PROXY_PORT)));
        return 0;
    }
    out("No active tunl tunnel.");
    out("Start one with `xlight` (option 4 or 5) or `xlight start --tunl`.");
    return 1;
}

// ---------------------------------------------------------------- pid file

function readPidFile() {
    return readJsonFile(PID_FILE, null);
}

function writePidFile(state) {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(PID_FILE, JSON.stringify(state, null, 2) + "\n");
}

function printStatus(state) {
    out("  Mode:       " + (state.mode || "?"));
    out("  Local URL:  " + (state.localUrl || ("http://127.0.0.1:" + state.proxyPort)));
    out("  VNC server: " + (state.vncTarget || "?"));
    if (state.audioReady) { out("  Audio:      on (server 5712, proxy 5711)"); }
    if (state.publicUrl) { out("  Public URL: " + state.publicUrl); }
    out("  Started:    " + (state.startedAt || "?"));
}

// Stop the recorded stack: tunnel first, then the tunl service (only
// when this CLI started it), then the proxy (only when this CLI
// started it). Returns true when something was stopped.
async function stopStack(state, removePid) {
    let stopped = false;
    if (state.tunlRunning) {
        try {
            await httpJson(tunlBase() + "/api/tunl/stop", { method: "POST", timeoutMs: 5000 });
            out("Tunnel stopped.");
        } catch { /* service already gone */ }
        stopped = true;
    }
    if (state.tunlServicePid && isPidAlive(state.tunlServicePid)) {
        await killPid(state.tunlServicePid);
        out("tunl helper stopped.");
        stopped = true;
    } else if (state.tunlServicePid) {
        stopped = true; // it was ours, already gone
    }
    if (state.proxyPid && isPidAlive(state.proxyPid)) {
        await killPid(state.proxyPid);
        out("xLight proxy stopped.");
        stopped = true;
    } else if (state.proxyPid) {
        stopped = true;
    }
    if (state.audioServerPid && isPidAlive(state.audioServerPid)) {
        await killPid(state.audioServerPid);
        out("Audio server stopped.");
        stopped = true;
    } else if (state.audioServerPid) {
        stopped = true;
    }
    if (state.audioProxyPid && isPidAlive(state.audioProxyPid)) {
        await killPid(state.audioProxyPid);
        out("Audio proxy stopped.");
        stopped = true;
    } else if (state.audioProxyPid) {
        stopped = true;
    }
    if (state.proxyExternal) {
        out("Note: the proxy on port " + state.proxyPort + " was already running");
        out("before xlight started it, so it was left running.");
    }
    if (removePid) {
        try { fs.unlinkSync(PID_FILE); } catch { /* gone */ }
    }
    return stopped;
}

async function stopCommand() {
    const state = readPidFile();
    if (!state) {
        out("xLight VNC is not running.");
        return 0;
    }
    const alive = (state.proxyPid && isPidAlive(state.proxyPid)) ||
        (await tcpConnect("127.0.0.1", state.proxyPort || DEFAULT_PROXY_PORT, 1000));
    if (!alive && !state.tunlRunning) {
        out("xLight VNC is not running (removing the old pid file).");
        try { fs.unlinkSync(PID_FILE); } catch { /* gone */ }
        return 0;
    }
    await stopStack(state, true);
    const cfg = loadConfig();
    if (cfg.autostart && cfg.autostart.enabled) {
        out("Autostart is still on — xLight VNC will start again when this");
        out("computer restarts. Run `xlight autostart off` to turn it off.");
    }
    out("xLight VNC stopped.");
    return 0;
}

async function statusCommand() {
    const state = readPidFile();
    if (!state) {
        out("xLight VNC is not running.");
        return 0;
    }
    const serving = await waitForHttp("http://127.0.0.1:" + (state.proxyPort || DEFAULT_PROXY_PORT) + "/xlight.html", 2000);
    const alive = state.proxyPid ? isPidAlive(state.proxyPid) : serving;
    if (!alive && !serving) {
        out("xLight VNC is not running (the pid file is stale).");
        return 0;
    }
    out("xLight VNC is running.");
    printStatus(state);
    const tunl = await tunlStatus();
    if (tunl && tunl.running) {
        out("  Tunnel:     " + (tunl.publicUrl || "running"));
    }
    return 0;
}

// ---------------------------------------------------------------- autostart

function autostartExec(state) {
    const args = ["start", ...(state.modeArgs || [])];
    if (state.proxyPort && state.proxyPort !== DEFAULT_PROXY_PORT) {
        args.push("--port", String(state.proxyPort));
    }
    if (state.vncTarget && state.vncTarget !== DEFAULT_VNC_HOST + ":" + DEFAULT_VNC_PORT) {
        args.push("--vnc", state.vncTarget);
    }
    args.push("--background", "--no-browser");
    return process.execPath + " " + SCRIPT_PATH + " " + args.join(" ");
}

function systemdAvailable() {
    try {
        const res = execFileSync("systemctl", ["--user", "show", "--property=Version"], { timeout: 10000, encoding: "utf8" });
        return !!res;
    } catch {
        return false;
    }
}

function enableAutostart(state) {
    const cfg = loadConfig();
    const exec = autostartExec(state);
    cfg.autostart = cfg.autostart || {};
    cfg.autostart.exec = exec;
    cfg.autostart.mode = state.mode;
    if (!IS_LINUX) {
        // Windows: best-effort scheduled task at logon.
        if (IS_WINDOWS) {
            return new Promise((resolve) => {
                execFile("schtasks", ["/create", "/tn", "xLight VNC", "/tr", exec, "/sc", "onstart", "/f"],
                         (error) => {
                             if (error) {
                                 out("Could not create the Windows autostart task automatically.");
                                 out("To add it by hand, run in an admin terminal:");
                                 out('  schtasks /create /tn "xLight VNC" /tr "' + exec + '" /sc onstart');
                                 cfg.autostart.enabled = false;
                                 cfg.autostart.method = "schtasks-failed";
                                 saveConfig(cfg);
                                 resolve({ enabled: false, method: "schtasks-failed" });
                                 return;
                             }
                             out("Autostart is on (Windows scheduled task \"xLight VNC\").");
                             cfg.autostart.enabled = true;
                             cfg.autostart.method = "schtasks";
                             saveConfig(cfg);
                             resolve({ enabled: true, method: "schtasks" });
                         });
            });
        }
        out("Autostart: this system is not Linux or Windows — no automatic");
        out("autostart was set up. Run this at login by hand:");
        out("  " + exec);
        cfg.autostart.enabled = false;
        cfg.autostart.method = "manual";
        saveConfig(cfg);
        return Promise.resolve({ enabled: false, method: "manual" });
    }
    if (!systemdAvailable()) {
        const user = (() => { try { return os.userInfo().username; } catch { return "root"; } })();
        out("Autostart: no systemd user service is available on this system,");
        out("so it was not enabled. Add this line to your crontab instead");
        out("(`crontab -e`):");
        out("  @reboot " + exec + " >> " + path.join(LOG_DIR, "autostart.log") + " 2>&1");
        out("Also run `loginctl enable-linger " + user + "` so");
        out("user services keep running after you log out.");
        cfg.autostart.enabled = false;
        cfg.autostart.method = "cron";
        cfg.autostart.cronLine = "@reboot " + exec;
        saveConfig(cfg);
        return Promise.resolve({ enabled: false, method: "cron" });
    }
    return new Promise((resolve) => {
        try {
            fs.mkdirSync(path.dirname(SYSTEMD_UNIT), { recursive: true, mode: 0o700 });
            const unit = [
                "[Unit]",
                "Description=xLight VNC (" + state.mode + ")",
                "After=network-online.target",
                "Wants=network-online.target",
                "",
                "[Service]",
                "Type=simple",
                "ExecStart=" + exec,
                "Restart=on-failure",
                "RestartSec=5",
                "",
                "[Install]",
                "WantedBy=default.target",
                "",
            ].join("\n");
            fs.writeFileSync(SYSTEMD_UNIT, unit);
        } catch (e) {
            out("Autostart could not be set up: " + e.message);
            cfg.autostart.enabled = false;
            cfg.autostart.method = "error";
            saveConfig(cfg);
            resolve({ enabled: false, method: "error" });
            return;
        }
        execFile("systemctl", ["--user", "daemon-reload"], () => {
            execFile("systemctl", ["--user", "enable", "xlight-vnc.service"], (error) => {
                if (error) {
                    out("Autostart: the service file is written, but enabling it failed.");
                    out("Try by hand: systemctl --user enable xlight-vnc.service");
                    cfg.autostart.enabled = false;
                    cfg.autostart.method = "systemd-failed";
                    saveConfig(cfg);
                    resolve({ enabled: false, method: "systemd-failed" });
                    return;
                }
                out("Autostart is on (systemd user service xlight-vnc).");
                cfg.autostart.enabled = true;
                cfg.autostart.method = "systemd";
                saveConfig(cfg);
                resolve({ enabled: true, method: "systemd" });
            });
        });
    });
}

async function autostartCommand(action) {
    const cfg = loadConfig();
    if (action === "status") {
        let enabled = false;
        let method = (cfg.autostart && cfg.autostart.method) || "none";
        if (IS_LINUX && fs.existsSync(SYSTEMD_UNIT)) {
            try {
                const res = await execCapture("systemctl", ["--user", "is-enabled", "xlight-vnc.service"], { timeout: 10000 });
                enabled = res.stdout.trim() === "enabled";
            } catch { enabled = false; }
        } else if (cfg.autostart && cfg.autostart.enabled) {
            enabled = true;
        }
        out("Autostart: " + (enabled ? "on" : "off") + (method !== "none" ? " (" + method + ")" : ""));
        if (cfg.autostart && cfg.autostart.mode) {
            out("Mode: " + cfg.autostart.mode);
        }
        if (cfg.autostart && cfg.autostart.exec) {
            out("Runs: " + cfg.autostart.exec);
        }
        return 0;
    }
    if (action === "off") {
        if (IS_LINUX && fs.existsSync(SYSTEMD_UNIT)) {
            await execCapture("systemctl", ["--user", "disable", "xlight-vnc.service"], { timeout: 15000 });
            try { fs.unlinkSync(SYSTEMD_UNIT); } catch { /* gone */ }
            await execCapture("systemctl", ["--user", "daemon-reload"], { timeout: 15000 });
        }
        if (IS_WINDOWS) {
            await execCapture("schtasks", ["/delete", "/tn", "xLight VNC", "/f"], { timeout: 15000 });
        }
        cfg.autostart = { enabled: false, method: "none" };
        saveConfig(cfg);
        out("Autostart is off — xLight VNC will not start on its own anymore.");
        return 0;
    }
    if (action === "on") {
        if (!cfg.lastModeArgs) {
            err("Start xLight VNC once first (for example: `xlight`), then run");
            err("`xlight autostart on` to enable starting it at login.");
            return 1;
        }
        const state = {
            mode: cfg.lastMode || "Start xLight VNC",
            modeArgs: cfg.lastModeArgs,
            proxyPort: cfg.lastProxyPort || DEFAULT_PROXY_PORT,
            vncTarget: cfg.lastVncTarget || (DEFAULT_VNC_HOST + ":" + DEFAULT_VNC_PORT),
        };
        await enableAutostart(state);
        return 0;
    }
    err("Usage: xlight autostart on|off|status");
    return 1;
}

// ---------------------------------------------------------------- menu

function printMenu() {
    out("");
    out("xLight VNC — what do you want to do?");
    out("");
    for (const line of MENU) { out("  " + line); }
    out("");
}

async function runMenu(opts) {
    while (true) {
        printMenu();
        const answer = await askLine("Choose an option (1-6): ");
        if (answer === null) { return 0; } // stdin closed
        const n = parseInt((answer || "").trim(), 10);
        if (n >= 1 && n <= 6) {
            if (n === 6) {
                return loginTunlCommand(opts);
            }
            const mode = {
                1: { password: false, noPassword: false, tunl: false },
                2: { password: true, noPassword: false, tunl: false },
                3: { password: false, noPassword: true, tunl: false },
                4: { password: true, noPassword: false, tunl: true },
                5: { password: false, noPassword: true, tunl: true },
            }[n];
            return startFlow(mode, opts);
        }
        out("Please choose 1-6.");
    }
}

async function loginTunlCommand(opts) {
    const svc = await ensureTunlService(true);
    if (!svc) { return 1; }
    const status = await tunlStatus();
    if (status && status.loggedIn) {
        out("Already logged in to tunl as " + (status.name || status.email) +
            (status.email && status.name ? " (" + status.email + ")" : "") + ".");
        return 0;
    }
    const ok = await tunlLoginFlow();
    return ok ? 0 : 1;
}

// ---------------------------------------------------------------- args

function printHelp() {
    out("xLight VNC " + VERSION + " — see and control a computer from your browser");
    out("");
    out("Menu (run `xlight` with no arguments):");
    out("  1. Start xLight VNC");
    out("  2. Start xLight VNC with password");
    out("  3. Start xLight VNC without password");
    out("  4. Start xLight VNC with password + tunl");
    out("  5. Start xLight VNC without password + tunl");
    out("  6. Login tunl");
    out("");
    out("Commands (the same choices without the menu):");
    out("  xlight                         Show the menu and pick 1-6");
    out("  xlight start [--password|--no-password] [--tunl] [--port N]");
    out("                                 [--vnc host:port] [--foreground|--background]");
    out("                                 [--no-browser] [--no-audio] — start xLight VNC");
    out("  xlight stop                    Stop the running xLight VNC");
    out("  xlight status                  Show whether it is running, and the URLs");
    out("  xlight url | xlight --url      Show the active tunl URL (if any)");
    out("  xlight login-tunl              Log in to tunl (menu option 6)");
    out("  xlight autostart on|off|status Start it again when the computer restarts");
    out("  xlight --help                  This help");
    out("  xlight --version               Show the version");
    out("");
    out("If no VNC server is running, xlight sets one up for this");
    out("computer automatically (TigerVNC on Linux, TightVNC on");
    out("Windows, Screen Sharing on macOS). Add --no-auto-setup to");
    out("`xlight start` to stop that and get the old error instead.");
    out("");
    out("On every start xlight also checks the audio stack (PulseAudio");
    out("+ the xlight_out sink + the audio server/proxy, Linux only)");
    out("and the browser, and installs/starts only what is missing.");
    out("Add --no-audio to `xlight start` to skip the audio setup.");
    out("An already installed browser is left alone; when none is");
    out("there, Google Chrome is installed and made the default.");
    out("");
    out("The VNC password belongs to the VNC server, not to xLight VNC.");
    out("Without a password anyone who can reach the page can control");
    out("the screen — use it only on your own computer.");
}

function parseArgs(argv) {
    const opts = {
        command: null,
        commandArg: null,
        password: false,
        noPassword: false,
        tunl: false,
        proxyPort: DEFAULT_PROXY_PORT,
        vncHost: DEFAULT_VNC_HOST,
        vncPort: DEFAULT_VNC_PORT,
        noBrowser: false,
        noAudio: false,
        public: false,
        background: true,
        foreground: false,
        autoSetup: true,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "start" || a === "stop" || a === "status" || a === "login-tunl" ||
            a === "url" || a === "autostart" || a === "help") {
            if (!opts.command) { opts.command = a; continue; }
        }
        if (a === "--help" || a === "-h") { opts.command = "help"; continue; }
        if (a === "--version" || a === "-V") { opts.command = "version"; continue; }
        if (a === "--url") { opts.command = "url"; continue; }
        if (a === "--password") { opts.password = true; continue; }
        if (a === "--no-password") { opts.noPassword = true; continue; }
        if (a === "--tunl") { opts.tunl = true; continue; }
        if (a === "--no-browser") { opts.noBrowser = true; continue; }
        if (a === "--no-audio") { opts.noAudio = true; continue; }
        if (a === "--no-auto-setup") { opts.autoSetup = false; continue; }
        if (a === "--public") { opts.public = true; continue; }
        if (a === "--foreground") { opts.foreground = true; opts.background = false; continue; }
        if (a === "--background") { opts.background = true; opts.foreground = false; continue; }
        if (a === "--port") {
            opts.proxyPort = parseInt(argv[++i] || "", 10) || DEFAULT_PROXY_PORT;
            continue;
        }
        if (a === "--vnc") {
            const v = argv[++i] || "";
            const m = v.match(/^(?:([^:]+):)?(\d+)$/);
            if (m) {
                opts.vncHost = m[1] || DEFAULT_VNC_HOST;
                opts.vncPort = parseInt(m[2], 10);
            }
            continue;
        }
        if (a === "on" || a === "off" || a === "status") {
            if (opts.command === "autostart" && !opts.commandArg) { opts.commandArg = a; continue; }
        }
        err("Unknown option: " + a);
        err("Run `xlight --help` to see the options.");
        process.exit(2);
    }
    if (opts.password && opts.noPassword) {
        err("Pick either --password or --no-password, not both.");
        process.exit(2);
    }
    return opts;
}

// ---------------------------------------------------------------- main

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    // Tunl service shares the proxy port; the service reads it from env.
    globalThis.__xlightProxyPort = opts.proxyPort;

    if (opts.command === "help") {
        printHelp();
        return 0;
    }
    if (opts.command === "version") {
        out("xlight-vnc " + VERSION);
        return 0;
    }
    if (opts.command === "stop") { return stopCommand(); }
    if (opts.command === "status") { return statusCommand(); }
    if (opts.command === "url") { return urlCommand(); }
    if (opts.command === "login-tunl") { return loginTunlCommand(opts); }
    if (opts.command === "autostart") { return autostartCommand(opts.commandArg || "status"); }
    if (opts.command === "start") {
        return startFlow(modeFromFlags(opts), opts);
    }
    // No command: the menu.
    return runMenu(opts);
}

main().then((code) => {
    process.exitCode = code || 0;
}).catch((e) => {
    err("xlight failed: " + (e && e.message ? e.message : e));
    process.exitCode = 1;
});
