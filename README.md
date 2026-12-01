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

### Windows — step by step

xLight VNC itself is just a web page, so on Windows you need two
small things first: a program that shares your Windows screen (a
"VNC server"), and Python to run the little web server that shows
the page.

1. **Install Python** from [python.org](https://www.python.org/downloads/)
   (tick "Add python to PATH" during install), then restart your
   terminal.
2. **Install a VNC server** to share your screen — for example
   [TightVNC](https://www.tightvnc.com/download.php). During its
   setup, choose a VNC password and remember it: that is the password
   people type to see your screen.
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
