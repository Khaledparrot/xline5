# xline

Private chat in **one HTML file**. Double-click it, type a key, and wait — anyone who types the
same key appears in the same room automatically. Text, photos, documents, voice notes, audio
calls and video calls, straight between the devices.

```
open the file  →  type the key  →  wait  →  talk
```

No account, no sign-up, no code to copy, nothing stored, and no server of your own to run.

---

## The app

The first screen is the whole brand: a white raven in one corner, `xline` in the other, one field
for the key, and two plain white icons at the bottom — **settings** (server and relay) and
**language** (English, Français, Español, हिन्दी).

## Joining a call is a choice

Nobody is pulled into a call. When someone starts one, everyone else gets a bar above the message
box — *Audio call in progress · 2 people — Join* — that stays for as long as the call runs. Until
you press Join you are not in the call: you are not counted, you have no tile, and the others do
not see you. You can keep sending messages the whole time.

Joining a video call turns your camera on, because that is what you accepted.

## The call grid follows the room

- Nobody has a camera on → **audio call**: one numbered circle per person.
- Anyone turns a camera on → **video call**: every tile becomes a square.
- A square belonging to someone without a camera is never black: it shows their number at the
  top and the raven in the middle.
- Switching the camera off again puts the whole room back to circles. It works in both
  directions, for anybody in the call.

## Screens

The app is one screen tall on every phone: only the message list scrolls, so the header stays at
the top and the message box stays at the bottom. Narrow phones (≤360 px) get tighter chrome, short
screens (≤620 px, including a phone held sideways) get a compact header and composer. Tested at
320×480, 360×640, 390×844, 412×915 and 640×360 — no horizontal overflow at any size.

## No duplicate messages

Every message carries an id, and each id is shown once. A message that arrives over the direct link
and again through the broker is displayed a single time.

## Text size

The app follows the phone's font size setting, capped at 130% so nothing is ever cut off, and it
is re-applied when the setting changes while the app is open.

## Photos

Tap a photo and it opens full screen, fitted to the phone in either orientation — never at its
raw size. Tap once to close, double-tap to zoom, pinch to zoom further and drag to move around.
Long-press for **Save** and **Close**.

## Finding each other

The app never stops looking. If the signaling connection is not open it reconnects within two
seconds, and it keeps announcing itself every seven seconds for as long as you are in the room, so
two people with the same code always meet even if they opened the app hours apart. Coming back to
the app when someone has already joined goes straight to the chat.

## Removing someone

Open **People** in the header and press *Remove*. A removal needs **half the room** to agree —
with two people, one vote is enough; with four, two.

When it goes through, the room **re-keys itself**: the new key is derived from the old one plus a
random salt that is sent only to the people who stayed. The removed device keeps the old key, so
it cannot follow, and typing the old key again lands in an empty room. Everyone still in the room
sees `Room re-keyed` in the chat.

Typing the same code again does **not** bring the removed person back: their device never received
the salt, so it lands in the old room, alone. Each staying device remembers only the salt — never
the key — so the removal still holds after a restart.

The people who stay see **nothing at all** change: the chat, its messages and their connection
carry on exactly where they were, with no waiting screen and no re-pairing. The re-key happens
underneath them.

The **removed device is the one that leaves** — it closes every connection and returns to the key
screen, while the people who voted stay exactly where they were. The Remove button stays disabled
after you press it: your vote is in, and you wait for the room to finish or for the vote to lapse.

## Numbers instead of names

Leaving the app and coming back **keeps your number**: it is remembered per room on the device and
claimed again when you rejoin, as long as nobody else is holding it. An empty room starts fresh at
0 — that is the only case where a number can change.

Nobody has to type a name. The first person in a room is **0**, the next **1**, then 2, 3… and
every message shows the sender's number, so a busy room stays readable.

- A number belongs to a person for as long as the room lives. When someone leaves, their number
  goes with them and nobody is renumbered — the gap simply stays empty.
- A newcomer always takes the next free number, never one that is in use.
- The room starts again at 0 once everybody has left.

Join and leave notices are a single small line that fades away after five seconds.

## How the pairing works

A browser cannot find another browser on its own — something has to introduce them. That is the
only job of the signaling server, and xline uses **free public MQTT brokers** (no key, no
account):

```
your device ──encrypted blobs──► broker (topic = scrambled room id) ◄──encrypted blobs── their device
     └───────────────────── then directly, peer to peer ─────────────────────┘
```

1. Both devices derive the same **room id** from the key and subscribe to the same topic.
2. They announce themselves; the WebRTC offer/answer travels through the broker, sealed with the
   room key. The announcement repeats, so two people opening the app at the same moment still
   find each other.
3. As soon as the direct link is up, the broker is not used for anything.

The broker sees a topic name that is a hash, and ciphertext. It never sees a key, a message or a
photo.

## Sending things

- **Text** — type and send.
- **Voice notes** — the mic button records and sends; tap again to stop.
- **Photos** — the plus button; images appear inline and open full size when tapped.
- **Documents** — anything else arrives as a card with the name and size; tap to save.
- Up to 40 MB per file, chunked and encrypted piece by piece, with a progress bar. Files travel
  directly between devices like everything else.

## Calls

Press the phone or the camera in the header. Everyone in the room joins the same call.

- **Audio call** — one numbered circle per person. A circle glows and vibrates while that person
  talks, driven by their real audio level.
- **Video call** — numbered square tiles in a centred grid, recomputed for every change in
  headcount: one person fills the screen, two stack, four make a 2×2, six a 2×3, with even
  padding, portrait or landscape, phone or desktop.
- **Joining is optional.** When someone starts a call, everyone sees it straight away — including
  people who connect while the call is already running — and can watch and listen before pressing
  *Join* or *Join with camera*.
- **The mic button on a tile silences that person on your device.** There is no host and no
  server in a peer-to-peer room, so nobody can switch off someone else's microphone — but you can
  stop hearing them, instantly, only for you.
- **Leaving works like any group call.** Hang up and the others stay; when the last other person
  leaves, a call with one person in it ends by itself. Come back and you see the whole room again:
  whoever is already in the call tells you who is there, so you are never left staring at your own
  tile.

A room is a mesh: each person sends one stream per other person, so video is comfortable up to
about four people and gets heavy after that.

## Staying connected in the background (APK)

The APK runs a **foreground service** (`KeepAliveService`), declared with
`android:foregroundServiceType="dataSync"`. Android does not freeze an app that has one, so the
WebView keeps its signaling socket open and the room stays connected while you are in another app.
It shows a quiet, ongoing "xline — Connected in the background" entry in the notification shade;
that entry is the price of staying alive, and it disappears when you swipe the app away.

Nothing else is needed: open the app once, enter the code, then switch away.

## Notifications

When someone joins your room or starts a call while the app is **in the background**, you get a
notification — a real Android notification in the APK, a system notification in a browser tab.

**What it cannot do:** notify you when the app is fully closed. Nothing can reach a closed app
without a push server (Firebase Cloud Messaging or similar) and a small backend to send the push;
xline has no server by design, so there is nothing to send it. That is the honest limit, not a
bug. Keep the app open in the background and the notification will arrive.

## When the direct connection fails

Not every network allows a peer-to-peer path — a VPN, a strict mobile carrier or a firewall can
block it. Two things happen, in this order, without you doing anything:

1. **The link is rebuilt.** Connections that will not open are thrown away and renegotiated every
   twelve seconds, and the signaling server is retried with a growing delay if it drops.
2. **The chat keeps working anyway.** If a direct link is still not up after ten seconds, that
   peer is switched to the **relayed** path: messages and voice notes travel through the same
   broker, sealed with the room key exactly like everything else. The room header says
   `· relayed` so you know.

Relayed means text and voice notes work everywhere, even on networks where nothing else does.
Photos, files and calls still need a direct link — those are the things that are genuinely
peer-to-peer.

**Test the relay** runs the same check with `iceTransportPolicy: relay`, so it answers one question
plainly: can a call work on this network at all? If it says no relay answered, no call can, until
a relay is reachable.

If the report says `host 2 … ice new / new`, the browser is offering your local address as a
`.local` name that nothing can resolve. Open `chrome://flags/#enable-webrtc-hide-local-ips-with-mdns`
in Chrome or Edge, set it to **Disabled**, restart the browser and run the report again. That
single flag is the usual reason a direct link never even starts probing.

If you want to fix the direct path itself, open the settings sheet and paste your own connection
servers, one per line:

```
stun:stun.example.org:3478
turn:turn.example.org:3478|username|password
```

**Test this device** on the waiting screen now uses those same servers and reports what it found:
`host`, `srflx` (your public address via STUN) and `relay` (a TURN server). If `relay` is 0, the
relay server could not be reached, which is exactly why a direct path is the only option left.

The waiting screen has two small links: **Copy connection details** (server, peers seen, ICE
state, browser — useful when asking for help) and **Test this device** (checks whether WebRTC
works at all in this browser, and tells you what to turn off if it does not).

The settings sheet has **Run diagnostics**, which takes about 45 seconds and prints four lines:

```
signaling broker.example:443: ok | NO ANSWER
direct (host only):  works | FAILED (nocand, ice new / new, host 0 srflx 0 relay 0)
through STUN:        works | FAILED (...)
through relay:       works | FAILED (...)
```

That separates the three things that can break — the introduction server, the direct path, and
the relay — so a failure can be named instead of guessed at.

## What is encrypted, and how

```
key (typed, never sent anywhere)
   │  PBKDF2-SHA256 · 600 000 rounds
   ▼
master key
   ├── HMAC("room") → room id  (hex)              → the topic the broker sees
   ├── HMAC("key")  → room key (AES-256-GCM)      → seals signaling, messages, files
   └── HMAC("fp")   → fingerprint XXXX-XXXX-XXXX-XXXX → shown in the room
```

- Every message, photo, file chunk and voice note is sealed with **AES-256-GCM** under a fresh
  random IV.
- Each pair of devices also runs an **ephemeral ECDH (P-256)** exchange over the encrypted data
  channel and switches to a **per-pair key**. After that the room key is not used for messages at
  all: a recording of the session stays unreadable even if the key leaks later.
- Transport is WebRTC, which adds DTLS-SRTP on top.
- Nothing is written to disk — no cookies, no storage, no logs, no analytics. The only external
  connections are the broker, a STUN server, and — only when a direct path is impossible — a
  public TURN relay that forwards sealed packets. Turn the relay off in settings if you prefer.

## What this does not protect

- **Your IP is visible to the person you talk to.** It is a direct connection; use a VPN if that
  matters — but note that a VPN with "WebRTC leak protection" switched on will block the app
  entirely (the built-in device test will say so).
- **A weak key is a weak room.** Four random words, or 16+ random characters.
- **The key is typed on your device.** A keylogger or a compromised phone defeats everything.
- **Public brokers are best-effort.** They are free, shared and occasionally busy.
- **No TURN means some networks cannot connect** — the relay setting is what gets you through.
- **Both devices must be open at the same time** to find each other.
- **No history.** Close the tab and the conversation is gone.

---

## Using it

**Computer:** double-click `xline.html`. Chrome, Edge, Firefox and Safari all work.

**Phone without hosting:** copy the file to the phone and open it with Chrome, or use the APK
below (own icon, no browser bar, screenshots blocked).

**Same Wi-Fi** gives the most reliable connection.

## Host it on GitHub Pages (5 minutes, free)

The repository is arranged so that the same folder serves the web app *and* builds the APK:
`index.html` at the root redirects to `www/index.html`, which is the app itself.

1. **Create the repository** — github.com → **New repository** → name it `xline` → **Public** →
   **Create repository**.
2. **Upload the files** — on the empty repo page click **uploading an existing file**, then drag
   in everything from this folder (`index.html`, `www/`, `scripts/`, `test/`, `package.json`,
   `capacitor.config.json`, `README.md`, `LICENSE`, `.github/`). Commit.
   *Do not upload `node_modules`.*
3. **Turn on Pages** — **Settings → Pages** → *Source*: **Deploy from a branch** →
   *Branch*: `main`, folder `/ (root)` → **Save**.
4. **Wait a minute**, then open `https://YOUR-USERNAME.github.io/xline/`.

That URL works on any phone and computer, installs to the home screen with its own icon, and
always serves the latest version you push.

Two notes: pushing also runs the APK workflow (Actions tab), which is harmless and gives you the
APK as a bonus. And do not commit your relay username and password — type them into the settings
sheet at runtime instead, so a public repo never carries them.

## Android APK

The APK is a real app, not a browser tab: its own raven icon, a dark launch window instead of
the default white splash, no address bar, no pinch zoom, no pull-to-refresh, and the hardware
back button leaves the call, then the room, then the app — the way any chat app behaves.

## Building the APK on GitHub (optional)

Push the folder to GitHub → **Actions → Build Android APK → Run workflow** → install the
`ghostline-debug-apk` artifact. `capacitor.config.json` points at `www/`;
`scripts/patch-android.mjs` adds the microphone permission, disables cloud backup and cleartext
traffic, and sets `FLAG_SECURE` so screenshots and the recents thumbnail are blocked.

Locally (JDK 21 + Android SDK):

```bash
npm install
npx cap add android && npx cap sync android
node scripts/patch-android.mjs
cd android && ./gradlew assembleDebug
```

## Get a free relay

There is no such thing as an unlimited free public relay — a relay carries every byte of a call,
so the ones that exist are small, shared and often dead (the app ships with several, and they are
frequently unreachable). Two free options that do work, in order of effort:

**1. A free TURN account (5 minutes, 50 GB/month).** Metered gives away a free TURN tier: sign up
at metered.ca, open *Dashboard → TURN Server*, and you get a host, a username and a credential.
Paste them into the settings sheet as two lines:

```
turn:global.relay.metered.ca:443?transport=tcp|USERNAME|CREDENTIAL
turn:global.relay.metered.ca:80|USERNAME|CREDENTIAL
```

The first one goes over TCP 443, so it works on networks that block UDP. Then run **Run
diagnostics** — `through relay:` should say `works`.

**2. A free-forever server running coturn (unlimited for personal use).** Oracle Cloud's *Always
Free* tier gives a small VM that never expires. Install Docker there, then:

```bash
docker run -d --name coturn --network host instrumentisto/coturn \
  -n --log-file=stdout --lt-cred-mech --user=xline:CHANGE_ME \
  --realm=xline --min-port=49160 --max-port=49200
```

Open UDP 3478 and 49160–49200 in the VM's firewall, then paste into the app:

```
turn:YOUR-IP:3478|xline|CHANGE_ME
turn:YOUR-IP:3478?transport=tcp|xline|CHANGE_ME
```

That is yours alone, has no quota, and only ever forwards encrypted packets.

## Your own relay (coturn)

The free public TURN servers come and go. If calls matter to you, run your own — it is one
container and it only ever forwards encrypted packets:

```bash
docker run -d --name coturn --network host instrumentisto/coturn \
  -n --log-file=stdout --lt-cred-mech --user=xline:CHANGE_ME \
  --realm=xline --min-port=49160 --max-port=49200
```

Then put it in the settings sheet as `turn:YOUR-IP:3478|xline|CHANGE_ME`, plus
`turn:YOUR-IP:3478?transport=tcp` for networks that block UDP, and open those ports on the host.

## Your own signaling broker (optional)

Any MQTT broker with WebSocket support will do. Mosquitto in Docker:

```bash
docker run -d --name xline-broker -p 8084:8084 \
  eclipse-mosquitto sh -c "printf 'listener 8084\nprotocol websockets\nallow_anonymous true\n' > /mosquitto/config/mosquitto.conf && mosquitto -c /mosquitto/config/mosquitto.conf"
```

Then put `ws://<your-host>:8084/` into the settings sheet. It still never sees a message.

---

## Tests

```bash
npm install
npx puppeteer browsers install chrome      # or set PUPPETEER_EXECUTABLE_PATH
npm test
```

94 checks, run against the real file opened from `file://`, with a real MQTT broker started by
the test:

- the page is a secure context with WebCrypto, WebRTC, recording, mic and WebSocket,
- the MQTT client connects, subscribes, publishes and ignores other topics,
- key derivation, sealing, wrong-key rejection, ephemeral pair keys,
- text, voice and a 90 KB document through the two-engine pipeline, byte for byte,
- two pages, same key, pairing automatically through the broker; a third page with a different
  key stays alone; two devices opening at the same instant still pair; a dead broker costs
  nothing; the hello repeats,
- a call invites the people already connected **and** anyone who joins mid-call,
- the call screen: own camera tile, one numbered tile per person, a centred 2×2 grid at four
  people, a mic button per remote tile, the speaking ring following the loud stream only,
  per-person silence, tiles leaving with their person, a clean hang-up,
- the first screen (brand, two icons, no prose), the language switch, the settings sheet,
- the layout at 390×844 and 1440×900.

- **a real call between two pages**: the peer-to-peer data channel opens, the far side shows the
  call screen, live audio actually arrives, and joining adds your own tile.

What the suite cannot check: whether a relay or a given network allows media. Where the test
machine gathers ICE candidates the connection is real; on a machine that does not, the same
checks fall back to synthetic streams and say so.

## Layout

```
www/index.html            the whole app: markup, styles, crypto, MQTT, WebRTC, UI
scripts/patch-android.mjs permissions, no backup, FLAG_SECURE (APK only)
test/e2e.mjs              the 47 checks
capacitor.config.json     points Capacitor at www/
.github/workflows/        builds the APK on every push
```

## Troubleshooting

| What you see | Why |
|---|---|
| Stuck on "Waiting for someone" | Nobody else is in the room yet, or their key differs (compare the fingerprint). |
| "Connecting…" for a while | The broker is unreachable; it retries by itself. Check the server line in **Copy connection details**. |
| Test this device says WebRTC is blocked | A VPN with WebRTC protection, a browser extension, or antivirus. Turn it off; the app lists the fixes. |
| A call connects but a tile stays black | That person has not pressed *Join with camera* yet, or their camera is off. |
| Video is choppy with five people | The room is a mesh: everyone uploads to everyone. Keep video calls to about four. |

## Licence

MIT (see `LICENSE`). Use it for lawful private communication.
