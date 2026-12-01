/*
 * xLight VNC — share this screen over the internet with tunl.
 *
 * Talks to the small companion service in host/tunl-server.mjs
 * (default http://<same host>:6081), which wraps the tunl SDK
 * (@urmatetech/tunl-sdk) and exposes a *.tunl.cloud link for the
 * VNC port.
 *
 * Login behaviour: if this computer already has a tunl login saved,
 * the service reports the account name and email straight away and
 * no login prompt is ever shown. Otherwise the panel shows a
 * one-time device-code login (8-digit code + link to approve at
 * urmate.tech); once approved, the token is saved on the host and
 * later visits are silent. No token is ever shown or stored here.
 *
 * Copyright (C) 2026 The xLight authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 */

import * as Log from "../core/util/logging.js";

const SERVICE_PORT = 6081;
const LOGIN_POLL_MS = 2000;

function _el(id) { return document.getElementById(id); }

function serviceBase() {
    return "http://" + window.location.hostname + ":" + SERVICE_PORT;
}

// If the page itself is open through a tunl link, the companion
// service (port 6081 on the host) is not reachable from this browser.
function serviceReachable() {
    return !window.location.hostname.endsWith(".tunl.cloud");
}

export const XLightTunl = {

    _ui: null,
    _loginTimer: null,

    // Called once from UI.start(), after the stock handlers are wired.
    init(UI) {
        this._ui = UI;

        const btn = _el("xlight_tunl_button");
        if (btn) {
            btn.addEventListener("click", () => this.togglePanel());
        }
        const loginBtn = _el("xlight_tunl_login_btn");
        if (loginBtn) {
            loginBtn.addEventListener("click", () => this.startLogin());
        }
        const startBtn = _el("xlight_tunl_start_btn");
        if (startBtn) {
            startBtn.addEventListener("click", () => this.startSharing());
        }
        const stopBtn = _el("xlight_tunl_stop_btn");
        if (stopBtn) {
            stopBtn.addEventListener("click", () => this.stopSharing());
        }
        const copyBtn = _el("xlight_tunl_copy_btn");
        if (copyBtn) {
            copyBtn.addEventListener("click", () => this.copyLink());
        }

        this.refresh();
    },

    togglePanel() {
        const panel = _el("xlight_tunl");
        const btn = _el("xlight_tunl_button");
        if (!panel || !btn) { return; }
        if (panel.classList.contains("noVNC_open")) {
            panel.classList.remove("noVNC_open");
            btn.classList.remove("noVNC_selected");
        } else {
            if (this._ui && typeof this._ui.closeAllPanels === "function") {
                this._ui.closeAllPanels();
            }
            panel.classList.add("noVNC_open");
            btn.classList.add("noVNC_selected");
            this.refresh();
        }
    },

    async refresh() {
        const statusEl = _el("xlight_tunl_status");
        if (!serviceReachable()) {
            this.showUnreachable(
                "This page is open through a tunl link, so the tunl " +
                "service on the host computer cannot be reached from " +
                "here. Open the screen from its local address " +
                "(http://localhost:6080) to share it.");
            return;
        }
        if (statusEl) { statusEl.textContent = "Checking tunl…"; }
        let status;
        try {
            const res = await fetch(serviceBase() + "/api/tunl/status");
            if (!res.ok) { throw new Error("status " + res.status); }
            status = await res.json();
        } catch (err) {
            Log.Warn("xLight tunl: service unreachable: " + err);
            this.showUnreachable(
                "Could not reach the tunl service on this computer. " +
                "On the computer sharing the screen, run: " +
                "node host/tunl-server.mjs — then open this panel again.");
            return;
        }
        this.render(status);
    },

    render(status) {
        const accountEl = _el("xlight_tunl_account");
        const loginEl = _el("xlight_tunl_login");
        const shareEl = _el("xlight_tunl_share");
        const statusEl = _el("xlight_tunl_status");
        const hintEl = _el("xlight_tunl_hint");
        if (hintEl) { hintEl.hidden = true; }

        if (status.loggedIn) {
            const who = status.name || status.email;
            if (statusEl) { statusEl.textContent = "tunl is ready."; }
            if (accountEl) {
                accountEl.hidden = false;
                accountEl.textContent = "Logged in as " + who +
                    (status.email && status.name &&
                     status.email !== status.name
                        ? " (" + status.email + ")" : "");
            }
            if (loginEl) { loginEl.hidden = true; }
            if (shareEl) { shareEl.hidden = false; }
        } else {
            if (statusEl) {
                statusEl.textContent = "Not logged in to tunl yet.";
            }
            if (accountEl) { accountEl.hidden = true; }
            if (loginEl) { loginEl.hidden = false; }
            if (shareEl) { shareEl.hidden = true; }
        }
        this.renderSharing(status);
    },

    renderSharing(status) {
        const startBtn = _el("xlight_tunl_start_btn");
        const stopBtn = _el("xlight_tunl_stop_btn");
        const urlBox = _el("xlight_tunl_url_box");
        const urlInput = _el("xlight_tunl_url");
        const statusEl = _el("xlight_tunl_status");
        if (status.running && status.publicUrl) {
            if (startBtn) { startBtn.hidden = true; }
            if (stopBtn) { stopBtn.hidden = false; }
            if (urlBox) { urlBox.hidden = false; }
            if (urlInput) { urlInput.value = status.publicUrl; }
            if (statusEl) {
                statusEl.textContent =
                    "Sharing — anyone with the link can see this screen.";
            }
        } else {
            if (startBtn) { startBtn.hidden = false; }
            if (stopBtn) { stopBtn.hidden = true; }
            if (urlBox) { urlBox.hidden = true; }
            if (urlInput) { urlInput.value = ""; }
        }
    },

    showUnreachable(message) {
        const statusEl = _el("xlight_tunl_status");
        const loginEl = _el("xlight_tunl_login");
        const shareEl = _el("xlight_tunl_share");
        const accountEl = _el("xlight_tunl_account");
        const hintEl = _el("xlight_tunl_hint");
        if (statusEl) {
            statusEl.textContent = "tunl service not reachable.";
        }
        if (loginEl) { loginEl.hidden = true; }
        if (shareEl) { shareEl.hidden = true; }
        if (accountEl) { accountEl.hidden = true; }
        if (hintEl) {
            hintEl.hidden = false;
            hintEl.textContent = message;
        }
    },

    async startLogin() {
        const statusEl = _el("xlight_tunl_status");
        if (statusEl) { statusEl.textContent = "Starting tunl login…"; }
        let data;
        try {
            const res = await fetch(serviceBase() + "/api/tunl/login",
                                    { method: "POST" });
            if (!res.ok) { throw new Error("login " + res.status); }
            data = await res.json();
        } catch (err) {
            Log.Warn("xLight tunl: login start failed: " + err);
            if (statusEl) {
                statusEl.textContent =
                    "Could not start tunl login. Is the tunl service running?";
            }
            return;
        }
        const codeBox = _el("xlight_tunl_code_box");
        const codeEl = _el("xlight_tunl_code");
        const linkEl = _el("xlight_tunl_auth_link");
        if (codeEl) { codeEl.textContent = data.userCode || ""; }
        if (linkEl) {
            linkEl.href = data.verificationUriComplete ||
                data.verificationUri || "#";
        }
        if (codeBox) { codeBox.hidden = false; }
        if (statusEl) {
            statusEl.textContent =
                "Open the link and enter the code — waiting for approval…";
        }
        this.pollLogin();
    },

    pollLogin() {
        if (this._loginTimer) { clearInterval(this._loginTimer); }
        this._loginTimer = setInterval(async () => {
            let data;
            try {
                const res = await fetch(serviceBase() +
                                        "/api/tunl/login/status");
                if (!res.ok) { throw new Error("login status " + res.status); }
                data = await res.json();
            } catch (err) {
                Log.Warn("xLight tunl: login status failed: " + err);
                return;
            }
            if (!data.pending) {
                clearInterval(this._loginTimer);
                this._loginTimer = null;
                const codeBox = _el("xlight_tunl_code_box");
                if (codeBox) { codeBox.hidden = true; }
                if (data.done) {
                    this.refresh();
                } else if (data.error) {
                    const statusEl = _el("xlight_tunl_status");
                    if (statusEl) {
                        statusEl.textContent = data.error === "denied"
                            ? "Login was denied. Try again when ready."
                            : "Login code expired. Press “Log in with " +
                              "tunl” for a new code.";
                    }
                }
            }
        }, LOGIN_POLL_MS);
    },

    async startSharing() {
        const statusEl = _el("xlight_tunl_status");
        if (statusEl) { statusEl.textContent = "Starting tunnel…"; }
        let res;
        try {
            res = await fetch(serviceBase() + "/api/tunl/start",
                              { method: "POST" });
        } catch (err) {
            Log.Warn("xLight tunl: start failed: " + err);
            if (statusEl) {
                statusEl.textContent = "Could not reach the tunl service.";
            }
            return;
        }
        if (res.status === 401) {
            // Not logged in: fall back to the login view.
            this.refresh();
            return;
        }
        let data = null;
        try {
            data = await res.json();
        } catch {
            // Not JSON — treated as a failed start below.
        }
        if (!res.ok || !data || !data.publicUrl) {
            if (statusEl) {
                statusEl.textContent =
                    "Could not start sharing. Try again.";
            }
            return;
        }
        this.renderSharing({ running: true, publicUrl: data.publicUrl });
        if (this._ui && typeof this._ui.showStatus === "function") {
            this._ui.showStatus("Sharing at " + data.publicUrl, "normal");
        }
    },

    async stopSharing() {
        try {
            await fetch(serviceBase() + "/api/tunl/stop",
                        { method: "POST" });
        } catch (err) {
            Log.Warn("xLight tunl: stop failed: " + err);
        }
        this.renderSharing({ running: false, publicUrl: null });
    },

    async copyLink() {
        const urlInput = _el("xlight_tunl_url");
        const statusEl = _el("xlight_tunl_status");
        if (!urlInput || !urlInput.value) { return; }
        try {
            await navigator.clipboard.writeText(urlInput.value);
            if (statusEl) { statusEl.textContent = "Link copied."; }
        } catch {
            urlInput.select();
            if (statusEl) {
                statusEl.textContent = "Copy did not work — the link is " +
                    "selected, press Ctrl+C.";
            }
        }
    },
};
