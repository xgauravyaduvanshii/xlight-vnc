## xLight VNC — see and control a computer from your browser

[![Test Status](https://github.com/xgauravyaduvanshii/xlight-vnc/workflows/Test/badge.svg)](https://github.com/xgauravyaduvanshii/xlight-vnc/actions?query=workflow%3ATest)
[![Lint Status](https://github.com/xgauravyaduvanshii/xlight-vnc/workflows/Lint/badge.svg)](https://github.com/xgauravyaduvanshii/xlight-vnc/actions?query=workflow%3ALint)

**xLight VNC is a free app that lets you see another computer's screen
inside your web browser — and control it with your mouse and keyboard,
with sound.** You do not need to install any viewer app: just open a
link in Chrome, Firefox, or Safari (on a computer or a phone) and press
Connect.

xLight VNC is a fork of noVNC 1.7.0 (MPL-2.0) — see the [upstream project](https://github.com/novnc/noVNC).

### What you can do with it

- See a remote computer's screen live in your browser and control it.
- Hear the remote computer's sound (music, videos, alerts).
- Copy and paste text between your computer and the remote one.
- Share your screen with anyone over the internet with a public link
  (see [Share your screen with tunl](#share-your-screen-with-tunl)
  below) — they only need the link and the screen password.
- Change quality, scaling, and frame rate from the Settings panel.

### Easiest way — install on Linux (snap)

If you use Ubuntu or another Linux with snap support, this is the
whole install:

1. Open a terminal.
2. Run:
   `sudo snap install xlight-vnc`
3. Start it with your VNC server's address, for example:
   `xlight-vnc --vnc localhost:5901`
4. Open the link it prints (usually `http://localhost:6080`), press
   **Connect**, and enter the VNC password if asked.

You can also run it as a background service — see
[Installation from snap package](#installation-from-snap-package)
below.

### Run it with one command — the `xlight` CLI

If you have Node.js 20 or newer, this is the easiest way on any
computer (Linux, Windows, or Mac). Install it in two steps — first
websockify, then the CLI:

1. **Install websockify first** (the small helper that connects the
   browser to the VNC server). It is quick — one command:
   `pip install websockify`
   (If `pip` is not found: on Windows install Python from
   [python.org](https://www.python.org/downloads/) and tick "Add
   python to PATH" during install; on Linux run
   `sudo apt install python3-pip` first. Do this step before the
   next one, otherwise `xlight` will stop and ask for it.)
2. **Then install the CLI:**
   `npm i -g xlight-vnc`

Then just run:

`xlight`

It asks what to do, with numbers:

```
1. Start xLight VNC
2. Start xLight VNC with password
3. Start xLight VNC without password
4. Start xLight VNC with password + tunl
5. Start xLight VNC without password + tunl
6. Login tunl
```

Type the number and press Enter. It starts in the background and
prints the link (usually `http://localhost:6080`) — the terminal is
free again right away. Use it like this:

- **Option 1** — just start, and enter the VNC password in the
  browser when asked.
- **Options 2 and 4** — it asks for a VNC password first (typed
  hidden, nobody can see it) and saves it on this computer, so it
  only asks once. The password belongs to the VNC server, not to
  xLight VNC — on Linux it is set with `vncpasswd`; on Windows set
  the same password in your VNC server (for example TightVNC).
- **Options 3 and 5** — no password at all. Only for your own
  computer: anyone who can open the page can control the screen,
  so the page listens on 127.0.0.1 only. If the VNC server still
  asks for a password, `xlight` says so plainly and does not start.
- **Options 4 and 5** — also share the screen over the internet
  with a public link like `https://something.tunl.cloud`. If this
  computer is already logged in to tunl, it shows your name and
  email and goes straight ahead. If an older tunl helper is already
  running on this computer, `xlight` upgrades it automatically —
  tunl-cli 0.1.2 or newer is needed for the tunnel to carry the
  VNC connection. If not, it offers two ways:
  (a) device login — it shows a big code and a link, you approve
  the code in the browser; (b) paste a token — make one at
  <https://urmate.tech/dashboard/tunnel/settings/api-tokens>
  after logging in, and paste it when asked. Either way the login
  is saved, so next time there is no login step.
- **Option 6** — only log in to tunl, without starting anything.
  If you are already logged in it just shows your name and email.
- **No VNC server yet?** — `xlight` sets one up by itself: it checks
  the system first (Windows, macOS, Linux, or a GitHub Codespace)
  and installs + starts the matching server (TigerVNC on Linux,
  TightVNC on Windows, Screen Sharing on macOS). Nothing to install
  by hand. Add `--no-auto-setup` to `xlight start` if you would
  rather do that part yourself.
- **Sound, too** — on every start `xlight` checks the audio stack
  (PulseAudio + the `xlight_out` sink + the audio server/proxy, on
  Linux) and installs + starts only what is missing, including the
  token routing the gateway needs so audio reaches the audio proxy
  instead of the VNC server. Add `--no-audio` to `xlight start` to
  skip that part. (Audio auto-setup is Linux-only for now.)
- **No browser yet?** — if no browser is installed, `xlight`
  installs Google Chrome (Chromium as a fallback) and makes it the
  default. A browser that is already there is left alone.

Other commands you will use:

- `xlight stop` — stop the running xLight VNC.
- `xlight status` — is it running, and what are the links?
- `xlight --url` (or `xlight url`) — show the public tunl link again,
  for when you forgot it. If no tunnel is running it says so plainly.
- `xlight autostart on` / `xlight autostart off` / `xlight autostart status`
  — start it again on its own when the computer restarts (on Linux
  this is a systemd user service; `xlight stop` leaves autostart
  on, only `autostart off` turns it off).
- `xlight start --password --tunl` — the same choices without the
  menu (`xlight start`, `xlight start --password`,
  `xlight start --no-password`, `xlight start --password --tunl`,
  `xlight start --no-password --tunl`, `xlight login-tunl`).
  Add `--foreground` to keep it in the terminal for debugging.

### Windows — step by step

xLight VNC itself is just a web page, so on Windows you need Python
to run the little web server that shows the page — and a program
that shares your Windows screen (a "VNC server"). `xlight` installs
the VNC server for you (from an administrator terminal); the steps
below are only if you would rather do it by hand.

1. **Install Python** from [python.org](https://www.python.org/downloads/)
   (tick "Add python to PATH" during install), then restart your
   terminal.
2. **Install a VNC server** to share your screen — for example
   [TightVNC](https://www.tightvnc.com/download.php). During its
   setup, choose a VNC password and remember it: that is the password
   people type to see your screen. (Skip this step if you use
   `xlight` — it installs TightVNC itself.)
3. **Download xLight VNC.** Open a terminal and run:
   `git clone https://github.com/xgauravyaduvanshii/xlight-vnc.git`
   (if you do not have git, install it from
   [git-scm.com](https://git-scm.com/download/win) first), then:
   `cd xlight-vnc`
4. **Install the web helper** (it connects the browser to the VNC
   server):
   `pip install websockify`
5. **Start xLight VNC:**
   `python utils/novnc_proxy --vnc localhost:5901`
   (5901 is the usual port of a VNC server on the same computer. If
   yours uses a different port, change the number.)
6. **Open your browser** and go to `http://localhost:6080`. Press
   **Connect** and enter your VNC password when asked. If you used
   the ready-made test setup, the password is `xlight12`.

To stop it, press Ctrl+C in the terminal.

### No install at all — try it in a GitHub Codespace

1. Go to <https://github.com/xgauravyaduvanshii/xlight-vnc> and
   press the green **Code** button, then **Codespaces** →
   **Create codespace on main**.
2. Wait a minute while the test computer (Linux desktop) starts.
3. Open the link shown at the end of the setup
   (`https://<your-codespace>-6080.app.github.dev/xlight.html`).
4. Press **Connect**. The test password is `xlight12`.

### No install at all — run it on Google Colab

Don't have a computer to install it on? Run the whole desktop inside
Google Colab — free, nothing to install on your own machine:

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/xgauravyaduvanshii/xlight-vnc/blob/main/xlight-vnc-colab.ipynb)

1. Press the **Open in Colab** button above. (Or download
   [`xlight-vnc-colab.ipynb`](xlight-vnc-colab.ipynb) from this repo
   and upload it at <https://colab.research.google.com>.)
2. Run the cells **top to bottom, one at a time**. Each cell has
   instructions above it telling you what it does and what to type:
   install xLight, install websockify, log in to tunl once, then
   start the desktop (menu option 5 — without password + tunl).
3. At the end you get a public link like `https://....tunl.cloud`.
   Open it in your browser and press **Connect** — the desktop
   appears.

Notes: when the Colab runtime stops, the desktop and the tunnel stop
too — just run the cells again. Never share your tunl token with
anyone, and don't save it inside the notebook.

### Share your screen with tunl

Want someone far away to see your screen without them installing
anything? xLight VNC can give your screen a public internet link
like `https://something.tunl.cloud`:

1. On the computer sharing its screen, open a terminal in the
   xLight VNC folder and install the small helper once:
   `cd host` then `npm i`
2. Start it:
   `node host/tunl-server.mjs`
   (it listens on port 6081; the VNC page stays on port 6080).
3. Open xLight VNC in your browser, open the left sidebar, and
   press the **Share** button.
4. **First time only:** press **Log in with tunl**. The panel shows
   a big 8-digit code and a link — open the link, enter the code,
   and approve it. Your login is saved on that computer.
   **If this computer is already logged in to tunl, there is no
   login step at all** — the panel shows your name and email
   directly ("Logged in as …").
5. Press **Start sharing** and press **Copy link**. Send that link
   to whoever needs to see your screen. They still need the VNC
   password.
6. Press **Stop sharing** when you are done — the link stops
   working immediately.

If the panel says the tunl service is not reachable, the helper from
step 2 is not running on that computer yet. If you opened the page
through a tunl link itself, open it from its local address
(`http://localhost:6080`) to share it.

### Installation from snap package

Running the command below installs the latest release of xLight VNC
from snap:

`sudo snap install xlight-vnc`

#### Running xLight VNC from snap directly

You can run the snap package installed xlight-vnc directly with, for example:

`xlight-vnc --listen 6081 --vnc localhost:5901 # /snap/bin/xlight-vnc if /snap/bin is not in your PATH`

If you want to use certificate files, due to standard snap confinement restrictions you need to have them in the /home/\<user\>/snap/xlight-vnc/current/ directory. If your username is jsmith an example command would be:

  `xlight-vnc --listen 8443 --cert ~jsmith/snap/xlight-vnc/current/self.crt --key ~jsmith/snap/xlight-vnc/current/self.key --vnc ubuntu.example.com:5901`

#### Running xLight VNC from snap as a service (daemon)

The snap package also has the capability to run a 'xlight-vnc' service which can be
configured to listen on multiple ports connecting to multiple VNC servers
(effectively a service running multiple instances of xlight-vnc).
Instructions (with example values):

List current services (out-of-box this will be blank):

```
sudo snap get xlight-vnc services
Key             Value
services.n6080  {...}
services.n6081  {...}
```

Create a new service that listens on port 6082 and connects to the VNC server
running on port 5902 on localhost:

`sudo snap set xlight-vnc services.n6082.listen=6082 services.n6082.vnc=localhost:5902`

(Any services you define with 'snap set' will be automatically started)
Note that the name of the service, 'n6082' in this example, can be anything
as long as it doesn't start with a number or contain spaces/special characters.

View the configuration of the service just created:

```
sudo snap get xlight-vnc services.n6082
Key                    Value
services.n6082.listen  6082
services.n6082.vnc     localhost:5902
```

Disable a service (note that because of a limitation in snap it's currently not
possible to unset config variables, setting them to blank values is the way
to disable a service):

`sudo snap set xlight-vnc services.n6082.listen='' services.n6082.vnc=''`

(Any services you set to blank with 'snap set' like this will be automatically stopped)

Verify that the service is disabled (blank values):

```
sudo snap get xlight-vnc services.n6082
Key                    Value
services.n6082.listen
services.n6082.vnc
```

### Browsers that work

Any modern browser: Chrome 89+, Firefox 89+, Safari 15+, Opera 75+,
Edge 89+, including on phones (iOS and Android).

### For developers

- Embedding the client in your own page: [docs/EMBEDDING.md](docs/EMBEDDING.md)
- Using it as a JavaScript library: [docs/LIBRARY.md](docs/LIBRARY.md)
- Host-side audio + tunl services: [host/README.md](host/README.md)
- Report a problem or ask for a feature:
  [github issues](https://github.com/xgauravyaduvanshii/xlight-vnc/issues)

### Authors/Contributors

See [AUTHORS](AUTHORS) for a (full-ish) list of authors. xLight VNC is
maintained by [Gaurav Kumar Yadav](https://github.com/xgauravyaduvanshii).

Licensed mainly under the [MPL 2.0](http://www.mozilla.org/MPL/2.0/), see
[the license document](LICENSE.txt) for details.
