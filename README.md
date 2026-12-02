# SIGHTLINE

**The web, on your terms.**

An AI accessibility assistant that helps visually impaired users understand and
fill in web forms on real, external websites — independently, and without ever
handing over control of what gets typed or submitted.

---

## The problem

A sighted person skims a form and knows instantly what it wants. A screen-reader
user hears `edit text, edit text, combo box` — labels that are missing,
ambiguous, or attached to the wrong control. Autofill tools make it worse: they
guess, they fill silently, and they happily put a phone number in a passport
field.

Sightline does the opposite. It **explains first, asks permission, then acts** —
and tells you honestly what actually landed.

## How it works

```
  ┌──────────────┐   detected fields    ┌──────────────┐    explain + match   ┌─────────────┐
  │  External    │ ───────────────────▶ │   Sightline  │ ───────────────────▶ │  Dashboard  │
  │  website     │                      │   API        │                      │  (you)      │
  │  (any form)  │ ◀─────────────────── │   + SQLite   │ ◀─────────────────── │             │
  └──────────────┘   approved values     └──────────────┘    your approval      └─────────────┘
         ▲                                                                            
         └── Chrome extension: reads the DOM, fills it, verifies it, can undo it
```

1. You enter an ordinary profile — name, email, address, work history.
2. You open any website with a form and pair the Chrome extension with a 6-character code.
3. The extension reads the **visible** form controls: labels, placeholders, input types, accessible names, dropdown options.
4. Sightline classifies each field and explains it in plain language — read aloud if you want.
5. It proposes a value from your profile, with a confidence score.
6. **You approve** — field by field, or all at once. You can edit any value first.
7. Only then does it fill the real page, driving React's own change tracker so modern sites register the input.
8. It reads every field back and reports what truly landed — including anything the page rejected or reformatted.
9. Filled fields are outlined on the page, and one press undoes everything.

## Observability

A live monitoring page at **http://localhost:4517/observability**, linked from
the dashboard rail. It shows requests per minute over the last hour, totals,
success versus failure, error rate, average and P95 latency, active devices,
a per-endpoint breakdown, the HTTP status distribution, and a live request log.

Everything on it comes from real traffic this server handled. There is no
seeding and no sample data: before anything has happened the page says "No
traffic yet" rather than drawing a plausible curve.

**How it works.** An Express middleware (`server/metrics.js`) times every
request and records method, a normalised route, status and duration. A rolling
hour of per-minute buckets and the last 5,000 durations live in memory; a
compact per-minute rollup goes to the existing SQLite database so a restart
does not blank the charts. Updates reach the page over Server-Sent Events as
traffic happens. `/api/metrics/*` excludes itself, so watching the dashboard
cannot inflate what it shows.

**What is never recorded:** request bodies, query strings, headers, profile
values, transcripts, audio, or the API key. Identifiers are stripped before
anything is stored — `/api/sessions/<uuid>/field/<sid>` becomes
`/api/sessions/:id/field/:sid`. The test suite asserts that a session id,
pairing code, name, email, phone number and query-string secret never appear
in the metrics.

**Active devices** are counted from heartbeats, not page views, and expire
after two minutes of silence, so a closed tab stops counting.

### Demonstrating it

Open the dashboard in one tab and `/observability` in another.

| Action | What changes |
|---|---|
| 1. Navigate between dashboard pages | Total requests, requests/minute, the per-minute bars, the live log, active devices |
| 2. Start a voice interaction with the assistant | `POST /api/voice/listen` and `/api/assistant/ask` appear in the endpoint table |
| 3. Ask the assistant to explain a field | `POST /api/assistant/ask` count rises; `/api/voice/reply/:replyId` appears |
| 4. Approve a field-fill suggestion | `POST /api/sessions/:id/approve` and `/fill` appear |
| 5. Press **Trigger a real error (500)** on the Observability page | Error rate and failed count rise, 500 joins the status distribution, the row goes red in the log |

Action 5 calls `/api/dev/boom`, which throws a genuine unhandled error and
returns a real 500 through the same instrumentation as everything else. It is
registered **only** when `NODE_ENV !== 'production'`; the test suite asserts it
returns 404 in production. There is also **Trigger a slow request** for moving
the latency numbers.

## Talking to it

Sightline has a voice assistant that can hear you and answer about the form in
front of you. Press the orb in the corner of the dashboard (or the **V** key),
speak, and it answers aloud in the same ElevenLabs voice.

| You say | What happens |
|---|---|
| "Explain this page" | Host, field count, how many are required, how many it can fill, how many are protected |
| "What is this field asking me?" | Explains the field you are *actually* in — the extension reports focus |
| "Why do they need it?" | Says plainly that the page does not say, and refuses to guess |
| "What should I enter next?" | Names the next required field and moves focus to it |
| "What would you put there?" | Reads the value from your profile, and asks for approval |
| "Approve" / "Fill it in" / "Undo that" | Goes through the same consent APIs the buttons use |
| "Speak slower" / "Repeat that" / "Stop" | Playback control |

Everything it says is also written on screen, and anything you can say you can
type — voice is never the only way in.

The same assistant also floats **on the external website itself**, injected by
the extension into a closed shadow root so the page cannot restyle or reach
it. There it explains the field you are actually in, proposes values, and
routes approve, fill and undo through exactly the same endpoints the dashboard
buttons use — one implementation of consent, not two. Microphone access on a
third-party site is granted per-site by the browser, so if a site has not been
given permission the assistant says so and the text box still works.

**Why it is rules, not a language model.** Every sentence Sightline speaks
about a form has to be traceable to something really in the page: a label, an
input type, a maxlength, a required flag, an option list. A language model
would fluently invent why a website wants your date of birth, and a blind user
has no way to catch it. So the answers are composed from the harvested field
data, and where the page does not say something — above all *why* information
is wanted — Sightline says it does not know. The test suite asserts that it
refuses to invent a motive.

## What it refuses to do

These are hard limits in the code, enforced at the server **and** again inside
the page — not preferences you can switch off.

**Never filled:** passwords · OTPs and verification codes · card numbers,
expiry, CVV · bank, IBAN and UPI details · Aadhaar, passport, SSN and other
government IDs · PINs · security questions · consent and agreement checkboxes.

**Never done:** submitting a form · making a payment · storing your personal
details on the server · letting a webpage instruct Sightline.

A page is treated as untrusted input throughout. The content script accepts
commands only over `chrome.runtime` and installs no `window.postMessage`
listener, so a malicious page cannot drive Sightline, approve anything on your
behalf, or read your profile.

## Privacy

| Data | Where it lives | How long |
|---|---|---|
| Your profile | Your browser's `sessionStorage` + server memory | This session; wiped on Stop or after 30 min idle |
| Field values | Nowhere persistent | Never written to the database |
| Activity log | SQLite — counts, categories, hostnames | Until you clear it |
| Preferences | SQLite | Until you change them |

The database schema has **no column that can hold a field value**. The test
suite asserts that no personal value ever appears in the activity log.

---

## Launching it

**As a desktop app** — no terminal, no localhost to remember:

```bash
cd desktop && npm install && npm start
```

Sightline opens its own window, starts its server and the practice site,
shows the welcome screen, and shuts everything down again when you quit.
If a Sightline server is already running on port 4517 it adopts that one
rather than starting a second, and leaves it running on quit. Launching
Sightline twice focuses the window that is already open.

**As a web app**, if you would rather run it yourself:

## Running it

Requires **Node 22.5+** (uses the built-in `node:sqlite` — no native builds).

```bash
npm install
npm run both          # starts the API on :4517 and the demo site on :7731
```

Then load the extension:

1. Open `chrome://extensions`
2. Turn on **Developer mode**
3. **Load unpacked** → choose the `extension/` folder

Open **http://localhost:4517** for the welcome screen, press **Enter demo**,
fill in a profile (or press *Use sample details*), then open the practice site
at **http://localhost:7731**, click the Sightline toolbar icon and press
**Use my open dashboard session**.

| Route | What it is |
|---|---|
| `/` | Welcome screen — the opening, the spoken introduction, demo access |
| `/app` | The dashboard: profile, pairing, review, result |

### Demo access

The **Enter demo** button opens Sightline without an account. There is no
authentication behind it, no account is created, and nothing is checked — it
says so on the screen. The sign-in panel beside it is the interface accounts
will use later; every field in it is disabled and nothing typed there is sent,
stored or validated. No part of Sightline claims to secure a real account.

### The spoken introduction (ElevenLabs)

On launch Sightline can introduce itself in its own voice. This needs an
ElevenLabs API key:

```bash
cp .env.example .env     # then put your key in ELEVENLABS_API_KEY
npm run voice:check      # confirms the key, the voice and the model
```

**Where the key goes depends on how you run Sightline.** The welcome screen
always names the exact file, and so does
*Sightline → Where to put the ElevenLabs key…* in the desktop menu bar:

| How you run it | File |
|---|---|
| `npm start`, `npm run both`, or `cd desktop && npm start` | `.env` in the project root |
| An installed/packaged build | `~/Library/Application Support/sightline-desktop/.env` (macOS) — a packaged app has no project folder, and must not write inside its own bundle |

A packaged build also keeps its database and voice cache in that same
directory, not inside the application bundle.

`npm run voice:check` contacts ElevenLabs and reports whether the key is
accepted, whether the configured voice exists on your account, whether the
model can speak, your remaining character quota, and then generates and caches
the real welcome clip. It never prints the key.

The voice is **Rachel** (`21m00Tcm4TlvDq8ikWAM`), ElevenLabs' calm narration
voice, with `eleven_turbo_v2_5` and `mp3_44100_128`. Override any of them in
`.env` with `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL_ID` and
`ELEVENLABS_OUTPUT_FORMAT` — Rachel needs a paid plan on some accounts, and if
yours refuses her Sightline says so and names the variable to change.

The key is read by the Sightline server and **never reaches the browser**. The
page asks the server for a named phrase (`welcome`), and the server calls
ElevenLabs and streams the audio back; the page cannot ask it to speak
arbitrary text. Generated audio is cached under `data/voice-cache`, so every
launch after the first is instant and works without a network.

Without a key the welcome screen says plainly that the voice is not set up and
shows how to configure it. It does **not** quietly substitute the browser's own
speech synthesiser. Everything else works regardless.

Controls: play, pause, replay, skip, mute (remembered), and a preference for
whether Sightline speaks on launch at all (stored in SQLite). If the browser
blocks autoplay — which is normal — a visible **Hear introduction** button is
already there, and the reason is stated rather than failing silently. Nothing
about the voice can stop you continuing.

Note that the dashboard's *other* narration — reading field explanations aloud
— still uses the browser's built-in speech, because it is generated live from
whatever page you are on. ElevenLabs is used for Sightline's own fixed script.

```bash
npm test              # starts the servers and runs all four suites (186 assertions)

npm run test:ext      #  23 — extension package: manifest, permissions, safety properties
npm run test:api      #  45 — API end-to-end, impersonating the extension
npm run test:browser  #  96 — real Chrome, real content script, the React demo site
npm run test:legacy   #  45 — real Chrome against an awkward plain-HTML page
npm run test:voice    #  93 — ElevenLabs proxy + the welcome screen, configured and not
npm run test:desktop  #  25 — the real Electron app: startup, single instance, shutdown
npm run test:desktop-voice  # 20 — real audio playing in the real desktop window
npm run test:conversation   # 49 — two-way voice: real mic → STT → grounded answer → TTS
npm run test:floating       # 25 — the floating assistant on the real demo website
npm run test:observability  # 53 — instrumentation, error rate, latency, sessions, privacy
```

`test:conversation` runs Chrome with a fake capture device, so MediaRecorder,
the level meter, end-of-speech detection, the upload, the transcript, the
answer and the spoken reply all genuinely execute. It also asserts the
grounding rules: that Sightline refuses to invent a website's motives, admits
when it cannot identify a field, and will not approve a protected one.

`test:desktop-voice` uses whatever key is in `.env`. With one, it checks that
an audio element really decodes and advances through ElevenLabs audio inside
the Electron window, and that skip, replay and mute act on it. With no key, it
checks the other half instead — that the setup instructions appear and name
the right file — so it is meaningful either way.

The voice suite runs a stand-in ElevenLabs server, so the whole proxy path is
exercised without a real key: the key is read from the environment, sent in the
right `xi-api-key` header, never reaches any page, response or log, the audio
format is pinned as a query parameter, audio is cached, unknown or arbitrary
phrases are refused, and every provider failure a real key can hit (401, 402,
404, 422, 429) becomes a plain message naming the `.env` variable to change.

The browser suites run the unmodified `extension/content.js` in real Chrome and
then check the page's DOM independently of Sightline's own report, so a field
only counts as filled if React's own state really holds the value.

One caveat, stated plainly: Chrome 150 refuses to activate unpacked extensions
under automation — both `--load-extension` and the CDP `Extensions` domain
register the id but never run it. The browser suites therefore load
`content.js` directly and stand in for the `chrome.runtime` boundary with a
shim that calls the same handler with the same payloads. Loading the extension
by hand through `chrome://extensions` is unaffected, and the bridge protocol
itself is covered end to end by the API suite.

### Building the desktop app

Electron 37 is required: it ships Node 22, and earlier builds bundle Node 20,
which has no `node:sqlite`. The packaged app runs the server with Electron's
own Node, so the machine it is installed on needs no Node at all.

```bash
cd desktop
npm run pack:mac    # macOS .app in desktop/dist/mac
npm run dist:win    # Windows installer + portable .exe in desktop/dist
```

**What has actually been tested:** the macOS bundle was built and run. It
starts its own server, serves the welcome screen, starts the practice site and
frees its ports on quit.

**The Windows build, honestly:** `npm run dist:win` does produce
`Sightline-Setup-0.1.0.exe` (NSIS installer) and `Sightline-Portable-0.1.0.exe`
from macOS — electron-builder downloads its own Wine to do it — and both are
valid PE32 Windows executables carrying a complete `resources/app`. **Neither
has been run on Windows**, because there is no Windows machine here. Treat them
as unverified until someone installs one. Two known caveats either way:

- They are **unsigned**. Windows SmartScreen will warn on first run; the user
  has to choose *More info → Run anyway*.
- A Wine-hosted NSIS build is not the same as building on Windows. For a build
  you can rely on, use the GitHub Actions workflow kept at
  `build/ci/build-windows.yml` — it builds on a real `windows-latest` runner
  and uploads both artifacts.

  It is parked outside `.github/workflows/` because pushing a workflow file
  needs a token with the `workflow` scope. To switch it on, once your token
  has that scope:

  ```bash
  mkdir -p .github/workflows
  git mv build/ci/build-windows.yml .github/workflows/build-windows.yml
  git commit -m "Enable the Windows build workflow" && git push
  ```

  Then run it from the repository's Actions tab, or push a `v*` tag.

Form filling still happens through the Chrome extension; the desktop app gives
the dashboard a home outside the browser.

### Docker (optional, server side only)

```bash
docker compose up --build
```

Serves the dashboard on 4517 and the practice site on 7731, with the SQLite
file on a named volume. The extension cannot run in a container — it loads into
the Chrome on your own machine — and it expects the API on `localhost:4517`, so
keep that port mapping as it is.

### The practice site is genuinely external

`demo/` serves **Northwind Logistics Careers** on a different port, and so a
different origin. Sightline has no privileged access to it — it is reached only
through the Chrome extension, exactly as any third-party site would be. It is
built with **React 18 controlled inputs**, which is the point: a naive
`element.value = "x"` is silently discarded by React. If Sightline fills this
form, it is driving React's change tracker correctly.

It also contains a password, an SMS code, an Aadhaar field, a card number and a
CVV — so you can watch Sightline refuse to touch them.

A second page, **http://localhost:7731/contact.html**, is the opposite kind of
site: plain HTML with no framework and inconsistent labelling — a placeholder
standing in for a label, an `aria-label`, bold text acting as a label, a table
layout, `aria-labelledby`, and radios whose question sits in a preceding `<b>`.
It also plants hidden, disabled and read-only inputs that must not be touched.

Sightline works on other sites with ordinary HTML forms too. It is **not**
universally compatible: heavily custom widgets (combobox divs, canvas-rendered
inputs, cross-origin iframes) are out of scope, and Sightline says so rather
than guessing.

---

## Layout

```
server/      Express API, SQLite, field-intelligence engine
  metrics.js   request instrumentation and the observability API
  fields.js    classification, explanation, value matching, safety rules
  assistant.js the conversational brain — grounded in harvested fields only
  voice.js     ElevenLabs text-to-speech, caching, the reply register
  stt.js       ElevenLabs speech-to-text
  db.js        SQLite — preferences and activity only, by design
  sessions.js  ephemeral in-memory sessions, 30-minute TTL
  index.js     REST API, SSE to the dashboard, long-poll bridge to the extension
web/         welcome screen, dashboard and observability (no build step)
  observability.*  the live monitoring page
  assistant.js the voice assistant: microphone, captions, transcript, controls
  welcome.*    the opening: thesis, spoken introduction, demo access
  index.html   the dashboard, served at /app
build/icons/ generated app icons (.icns, .ico, PNG set) — `npm run icons`
extension/   Chrome extension (Manifest V3)
  content.js   DOM inspection, React-safe filling, verification, undo
  background.js  the bridge: chrome.runtime ↔ HTTP long-poll
demo/        the external practice sites (separate origin)
  site/index.html    React 18 careers form, controlled inputs
  site/contact.html  plain-HTML clinic form with awkward labelling
desktop/     the Electron application (main process, splash, build config)
scripts/     the four test suites and the dev runner
```

## Branches

| Branch | Scope |
|---|---|
| `main` | Release baseline |
| `frontend` | Dashboard UI, styling, accessibility interface |
| `backend` | Express API, routes, SQLite, field-intelligence engine |
| `integration` | Chrome extension, the bridge, end-to-end flow — **the complete runnable app** |

## Accessibility

Keyboard shortcuts `1`–`4` (steps), `A` (approve all), `F` (fill), `U` (undo),
`R` (read aloud), `Escape` (stop and discard). Every control has a visible focus
ring and an accessible name. Speech narration uses the browser's own voice at an
adjustable rate. Contrast, motion and text size are all adjustable, and
`prefers-reduced-motion` is honoured. Status changes are announced through an
`aria-live` region, so they reach a screen reader whether or not speech is on.

## Licence

MIT
