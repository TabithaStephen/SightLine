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

Open the dashboard at **http://localhost:4517**, fill in a profile (or press
*Use sample details*), then open the practice site at **http://localhost:7731**,
click the Sightline toolbar icon and press **Use my open dashboard session**.

```bash
npm test              # starts the servers and runs all four suites (186 assertions)

npm run test:ext      #  23 — extension package: manifest, permissions, safety properties
npm run test:api      #  45 — API end-to-end, impersonating the extension
npm run test:browser  #  96 — real Chrome, real content script, the React demo site
npm run test:legacy   #  45 — real Chrome against an awkward plain-HTML page
```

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

### Desktop app (optional)

```bash
cd desktop && npm install && npm start
```

An Electron shell that starts the server and the practice site itself and opens
the dashboard in a native window, with a menu item that tells you exactly where
the extension folder is. Electron 37 is required because it ships Node 22 —
earlier builds bundle Node 20, which has no `node:sqlite`. Form filling still
happens through the Chrome extension; the desktop app just gives the dashboard
a home outside the browser.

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
  fields.js    classification, explanation, value matching, safety rules
  db.js        SQLite — preferences and activity only, by design
  sessions.js  ephemeral in-memory sessions, 30-minute TTL
  index.js     REST API, SSE to the dashboard, long-poll bridge to the extension
web/         the dashboard (no build step — plain HTML, CSS, JS)
extension/   Chrome extension (Manifest V3)
  content.js   DOM inspection, React-safe filling, verification, undo
  background.js  the bridge: chrome.runtime ↔ HTTP long-poll
demo/        the external practice sites (separate origin)
  site/index.html    React 18 careers form, controlled inputs
  site/contact.html  plain-HTML clinic form with awkward labelling
desktop/     optional Electron shell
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
