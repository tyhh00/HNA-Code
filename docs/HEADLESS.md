# Running HNA-Code on a headless Linux box

`hna-code-server` is the same app without Electron's window: the main process and the renderer are
the desktop ones, and your browser is the display. Use it on a server you normally reach over SSH.

## Start it

```bash
git clone https://github.com/tyhh00/HNA-Code && cd HNA-Code
npm ci --omit=dev               # skips Electron
node bin/hna-code-server.js     # prints a sign-in link
```

It listens on `127.0.0.1:7420` only. From your own computer, open a tunnel and then the link:

```bash
ssh -N -L 7420:127.0.0.1:7420 you@your-server
```

`--print-url` prints the link again. `--help` lists every option. Node 22 or newer.

## What is different in a browser

- **Closing the tab stops nothing.** Boards live on the server. Open the page again and every cell
  shows its screen and scrollback; anything that finished meanwhile is glowing.
- One tab drives a board at a time; the newest wins and the older one offers to take it back.
- After a server restart, a cell starts again when its board is opened. Claude cells resume their
  conversation. Other agents start fresh.
- Paste or drop a file onto a cell: it is stored on the server (in a private directory under the
  system temp directory, 50 MB at most) and its path is typed for you.

## Resource limits

An agent that runs away with memory should not take the machine's real work down with it. With
limits on, each cell runs in its own systemd scope with a memory cap, inside one slice with a total
cap. The kernel enforces both: what goes over is killed, and nothing outside the pool is touched.

```bash
node bin/hna-code-server.js --mem-cell 3G --mem-total 12G --cpu 1200%
```

The toolbar shows the pool's usage and how many processes were stopped. The same limits are in
Settings (also in the desktop app on Linux); options given on the command line win and lock them.

To manage the total yourself, define a slice and pass `--slice agents.slice` without `--mem-total`:

```ini
# ~/.config/systemd/user/agents.slice
[Slice]
MemoryMax=12G
MemorySwapMax=0
CPUQuota=1200%
```

Needs cgroup v2 and a systemd user session. If limits are on and cannot be applied, cells refuse to
start rather than run without them.

Not covered: anything an agent starts through a system daemon, most notably `docker run`. Those
processes belong to the daemon, so give such containers their own `--memory`.

## As a service

```ini
# ~/.config/systemd/user/hna-code.service
[Unit]
Description=HNA-Code server

[Service]
WorkingDirectory=%h/HNA-Code
ExecStart=/usr/bin/node bin/hna-code-server.js --mem-cell 3G --mem-total 12G
Restart=on-failure
MemoryMax=1G

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now hna-code
loginctl enable-linger "$USER"   # keep it running after you log out
```

## Security

Whoever can sign in has a shell as your user.

- The link holds a random token kept in `~/.config/hna-code-server/token` (mode 0600). Delete that
  file and restart to sign every browser out.
- The browser gets it as an `HttpOnly`, `SameSite=Strict` cookie, and WebSocket and upload requests
  must also come from the server's own origin, so a page on another localhost port cannot use it.
- Traffic is plain HTTP, so it refuses to listen beyond loopback unless you pass `--allow-remote`.
  Do that only behind a VPN or a TLS proxy.

## How it works

`src/server/electron-shim.js` implements the few Electron calls `src/main/main.js` makes.
`src/server/hub.js` connects tabs to boards over a WebSocket and mirrors each terminal in a headless
xterm, which is what a returning tab is painted from. The page runs the desktop `preload.js`
unchanged against a WebSocket-backed `ipcRenderer`, so the two front ends share one API.
