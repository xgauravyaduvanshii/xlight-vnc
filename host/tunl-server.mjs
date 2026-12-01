#!/usr/bin/env node
/*
 * xLight VNC — tunl companion service.
 *
 * A tiny HTTP service (plain node:http, no framework) that lets the
 * xLight client in the browser share this computer's VNC screen over
 * the internet through a *.tunl.cloud link, using the tunl SDK
 * (@urmatetech/tunl-sdk). It runs next to websockify on the same host
 * — the browser talks to it directly, so websockify never has to run
 * commands.
 *
 *   node host/tunl-server.mjs
 *   XLIGHT_TUNL_PORT=6081 XLIGHT_VNC_PORT=6080 node host/tunl-server.mjs
 *
 * Login behaviour (matches the tunl CLI):
 *   - If this computer already has a tunl login saved
 *     (~/.urmate-tunnel/config.json), the service never asks for a
 *     login again — GET /api/tunl/status shows the account name and
 *     email straight away.
 *   - If not, POST /api/tunl/login starts a device-code login: the UI
 *     shows an 8-digit code and a link; the user approves the code at
 *     urmate.tech and the token is saved by the tunl CLI config, so
 *     later runs are silent.
 *
 * Security: the service binds 127.0.0.1 by default (override with
 * XLIGHT_TUNL_HOST). Tokens are NEVER returned by any endpoint and
 * never logged. The SDK keeps its working files (including a
 * .env.local it writes) under ~/.cache/xlight-tunl, never in the repo.
 *
 * Copyright (C) 2026 The xLight authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startTunnel } from "@urmatetech/tunl-sdk";
import { me, pollDeviceToken, startDeviceAuth } from "@urmatetech/tunl-cli/api";
import { getConfig, saveToken } from "@urmatetech/tunl-cli/config";

const SERVICE_HOST = process.env.XLIGHT_TUNL_HOST || "127.0.0.1";
const SERVICE_PORT = parseInt(process.env.XLIGHT_TUNL_PORT || "6081", 10) || 6081;
const VNC_PORT = parseInt(process.env.XLIGHT_VNC_PORT || "6080", 10) || 6080;

// Working dir for the SDK (it writes a .env.local with the tunnel URL
// after a tunnel starts). Kept outside the repo on purpose.
const STATE_DIR = path.join(os.homedir(), ".cache", "xlight-tunl");
fs.mkdirSync(STATE_DIR, { recursive: true });

// One tunnel and one login at a time.
let tunnel = null; // { publicUrl, tunnelId, stop }
let login = null;  // { pending, done, email, error, userCode,
                   //   verificationUri, verificationUriComplete, deviceCode }

// The tunl-cli version this service runs. The CLI reads it from
// /api/tunl/status to decide whether a running service is safe to
// reuse — 0.1.2+ is needed for the tunnel to carry websockets.
let tunlCliVersion = "";
try {
    tunlCliVersion = JSON.parse(
        fs.readFileSync(new URL("./node_modules/@urmatetech/tunl-cli/package.json", import.meta.url), "utf8")
    ).version || "";
} catch { /* helper not installed yet — the CLI installs it first */ }

function log(line) {
    console.log("[tunl] " + line);
}

function groupCode(code) {
    return code.length === 8 ? code.slice(0, 4) + "-" + code.slice(4) : code;
}

function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
}

function sendText(res, status, text) {
    res.writeHead(status, {
        "Content-Type": "text/plain",
        "Access-Control-Allow-Origin": "*",
        "Content-Length": Buffer.byteLength(text),
    });
    res.end(text);
}

// Who is logged in on this computer, if anyone. A bad or expired
// token is treated as "not logged in" — the saved token is left
// alone, the user can log in again from the UI.
async function accountStatus() {
    const token = getConfig().token;
    if (!token) { return { loggedIn: false, name: "", email: "" }; }
    try {
        const info = await me();
        const user = (info && info.user) || {};
        return {
            loggedIn: true,
            name: user.name || user.email || "",
            email: user.email || "",
        };
    } catch {
        return { loggedIn: false, name: "", email: "" };
    }
}

function tunnelStatus() {
    return {
        running: !!tunnel,
        publicUrl: tunnel ? tunnel.publicUrl : null,
        tunnelId: tunnel ? tunnel.tunnelId : null,
    };
}

function loginStatus() {
    if (!login) { return { pending: false, done: false, email: "", error: "" }; }
    return {
        pending: !!login.pending,
        done: !!login.done,
        email: login.email || "",
        error: login.error || "",
    };
}

// Background poll for one device login: waits for the user to approve
// the code at urmate.tech, then saves the minted token with the tunl
// CLI's own config handling and looks up the account email.
async function pollLogin(deviceCode, intervalMs, expiresAt) {
    while (Date.now() < expiresAt) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        // A newer login replaced this one, or it was abandoned.
        if (!login || !login.pending || login.deviceCode !== deviceCode) { return; }
        let result;
        try {
            result = await pollDeviceToken(deviceCode);
        } catch {
            continue; // Transient API error: keep waiting.
        }
        if (result && result.token) {
            saveToken(result.token);
            let email = "";
            try {
                const info = await me();
                email = (info && info.user && info.user.email) || "";
            } catch {
                // Non-fatal: the token is saved, the email is a nicety.
            }
            login = { pending: false, done: true, email, error: "",
                      deviceCode, userCode: login.userCode,
                      verificationUri: login.verificationUri,
                      verificationUriComplete: login.verificationUriComplete };
            log("Login approved" + (email ? " for " + email : "") + ".");
            return;
        }
        if (result && result.status === "denied") {
            login = { ...login, pending: false, done: false, error: "denied" };
            log("Login was denied in the dashboard.");
            return;
        }
        if (result && result.status === "expired") {
            login = { ...login, pending: false, done: false, error: "expired" };
            log("Login code expired.");
            return;
        }
    }
    if (login && login.pending && login.deviceCode === deviceCode) {
        login = { ...login, pending: false, done: false, error: "expired" };
        log("Login timed out waiting for approval.");
    }
}

async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Content-Length": "0",
        });
        res.end();
        return;
    }

    if (pathname === "/" && req.method === "GET") {
        sendText(res, 200, "xlight-tunl-server ok\n");
        return;
    }

    if (pathname === "/api/tunl/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
    }

    if (pathname === "/api/tunl/status" && req.method === "GET") {
        const account = await accountStatus();
        sendJson(res, 200, { ...account, ...tunnelStatus(), tunlCliVersion });
        return;
    }

    if (pathname === "/api/tunl/login/status" && req.method === "GET") {
        sendJson(res, 200, loginStatus());
        return;
    }

    if (pathname === "/api/tunl/login" && req.method === "POST") {
        // A login is already waiting: hand back the same code instead
        // of starting a second one.
        if (login && login.pending) {
            sendJson(res, 200, {
                pending: true,
                verificationUri: login.verificationUri,
                verificationUriComplete: login.verificationUriComplete,
                userCode: login.userCode,
            });
            return;
        }
        let start;
        try {
            start = await startDeviceAuth("xlight-vnc");
        } catch (err) {
            sendJson(res, 500, { error: "Could not start tunl login: " + err.message });
            return;
        }
        const expiresAt = Date.now() + (start.expiresIn || 600) * 1000;
        login = {
            pending: true,
            done: false,
            email: "",
            error: "",
            deviceCode: start.deviceCode,
            userCode: groupCode(start.userCode || ""),
            verificationUri: start.verificationUri,
            verificationUriComplete: start.verificationUriComplete ||
                start.verificationUri,
        };
        log("Device login started (code " + login.userCode + ").");
        // Poll in the background; the response goes out immediately.
        pollLogin(start.deviceCode,
                  Math.max(1000, (start.interval || 5) * 1000),
                  expiresAt).catch(() => { /* login state holds the error */ });
        sendJson(res, 200, {
            pending: true,
            verificationUri: login.verificationUri,
            verificationUriComplete: login.verificationUriComplete,
            userCode: login.userCode,
        });
        return;
    }

    if (pathname === "/api/tunl/start" && req.method === "POST") {
        if (tunnel) {
            sendJson(res, 200, { running: true,
                                 publicUrl: tunnel.publicUrl,
                                 tunnelId: tunnel.tunnelId });
            return;
        }
        if (!getConfig().token) {
            sendJson(res, 401, { error: "login_required" });
            return;
        }
        try {
            const handle = await startTunnel({
                port: VNC_PORT,
                name: "xLight VNC",
                cwd: STATE_DIR,
                log: (line) => log(line),
            });
            tunnel = {
                publicUrl: handle.publicUrl,
                tunnelId: handle.tunnelId,
                stop: handle.stop,
            };
            log("Tunnel started: " + handle.publicUrl);
            sendJson(res, 200, { running: true,
                                 publicUrl: handle.publicUrl,
                                 tunnelId: handle.tunnelId });
        } catch (err) {
            log("Tunnel failed to start: " + err.message);
            sendJson(res, 500, { error: "Could not start tunnel: " + err.message });
        }
        return;
    }

    if (pathname === "/api/tunl/stop" && req.method === "POST") {
        if (tunnel) {
            try { tunnel.stop(); } catch { /* already stopped */ }
            log("Tunnel stopped.");
            tunnel = null;
        }
        sendJson(res, 200, { running: false });
        return;
    }

    sendJson(res, 404, { error: "not found" });
}

const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
        log("Request error: " + err.message);
        try { sendJson(res, 500, { error: "internal error" }); } catch { /* closed */ }
    });
});

function shutdown(signal) {
    log("Shutting down (" + signal + ").");
    if (tunnel) {
        try { tunnel.stop(); } catch { /* already stopped */ }
        tunnel = null;
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.listen(SERVICE_PORT, SERVICE_HOST, () => {
    log("Listening on http://" + SERVICE_HOST + ":" + SERVICE_PORT +
        " (sharing VNC port " + VNC_PORT + ").");
});
