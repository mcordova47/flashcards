// Shared rig for the browser suites: serve the built site, drive a real
// Chrome against it, and count assertions.
//
// Chrome is not bundled — puppeteer-core drives whatever is already
// installed. Set CHROME=/path/to/chrome if yours is somewhere unusual.

import http from "http"
import fs from "fs"
import os from "os"
import path from "path"
import puppeteer from "puppeteer-core"
import { fileURLToPath } from "url"
import { parseCsv } from "../../tools/deck-source.mjs"
import { handle } from "../../netlify/functions/progress.mjs"
import { handle as handleNotes } from "../../netlify/functions/notes.mjs"
import { qrDataUrl } from "../../src/Flashcards/Sync.js"

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const PUBLIC = path.join(REPO, "public")

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
}

const CHROME = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].filter(Boolean)

export const chrome = () => {
  const found = CHROME.find(p => fs.existsSync(p))
  if (!found) throw new Error("No Chrome found. Set CHROME=/path/to/chrome")
  return found
}

// Read from source so a deliberate change needs no test edit, while an
// accidental mismatch between app and source still fails.
const readConstant = (file, pattern) =>
  fs.readFileSync(path.join(REPO, file), "utf-8").match(pattern)[1]

const DECK_MODULE = { es: "Spanish", de: "German" }

export const deckFingerprint = (code = "es") =>
  readConstant(`src/Flashcards/Data/Deck/${DECK_MODULE[code]}.purs`, /fingerprint = "([a-f0-9]+)"/)

export const formatVersion = () =>
  Number(readConstant("src/Flashcards/Types/Progress.purs", /currentVersion = (\d+)/))

// The flashcards' key, which is the default only because most suites are
// about them. `open` and `stored` take another for any other page.
export const storageKey = "flashcards.es.v1"

// The shipped Spanish deck, read from the CSV the generator reads. Fixtures
// derive what they need from this rather than hardcoding words, so they stay
// honest when the deck changes.
let deckCache = null
export const spanishDeck = () => deckCache ?? (deckCache = readSpanishDeck())

const readSpanishDeck = () => {
  const [header, ...body] = parseCsv(fs.readFileSync(path.join(REPO, "data/es-1000.csv"), "utf-8"))
  const slug = header.indexOf("Slug")
  return body.filter(cells => cells.length > 1).map(cells => ({
    rank: Number(cells[0]), english: cells[1].trim(), word: cells[2].trim(), slug: cells[slug].trim(),
  }))
}

// The slug progress is keyed by, for the card standing at a given rank.
// Fixtures still name cards by rank because that is how the deck reads, and
// this is the one place that turns a position into an identity.
export const slugAt = rank => spanishDeck().find(c => c.rank === rank).slug

// The word shown for the card at a given rank.
export const wordAt = rank => spanishDeck().find(c => c.rank === rank).word

// The stored record for the card at a given rank.
export const storedAt = (cards, rank) => cards.find(c => c.slug === slugAt(rank))

// Ranks that share an English gloss with an earlier card, and so are barred
// from production.
export const nonCanonicalRanks = () => {
  const seen = new Set()
  const barred = new Set()
  for (const { rank, english } of spanishDeck()) {
    if (seen.has(english)) barred.add(rank)
    else seen.add(english)
  }
  return barred
}

// A device with the real voice buried among novelty ones, delivered late the
// way engines actually deliver it.
export const VOICES = [
  { name: "Eddy (Spanish (Spain))", lang: "es-ES" },
  { name: "Mónica", lang: "es-ES" },
  { name: "Eddy (Spanish (Mexico))", lang: "es-MX" },
  { name: "Paulina", lang: "es-MX" },
  { name: "Paulina (Enhanced)", lang: "es-MX" },
  { name: "Rocko (Spanish (Mexico))", lang: "es-MX" },
]

// `early` is a device that already knows its voices when the page loads, as
// most do after the first visit: they are there before the page's own startup
// has finished, so nothing may depend on hearing about them afterwards.
// No `voiceschanged` follows either, as on a device that has nothing new to say.
export const speechStub = (voices = VOICES, { delay = 250, early = false } = {}) => `
  window.__spoken = []
  window.__cancels = 0
  let busy = false
  let voices = ${early ? JSON.stringify(voices) : "[]"}
  const listeners = []
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
    get speaking() { return busy },
    get pending() { return false },
    cancel() { window.__cancels += 1; busy = false },
    getVoices() { return voices },
    addEventListener(type, fn) { if (type === "voiceschanged") listeners.push(fn) },
    speak(u) {
      busy = true
      window.__spoken.push({ text: u.text, lang: u.lang, rate: u.rate, voice: u.voice && u.voice.name })
    },
  }})
  window.SpeechSynthesisUtterance = function (text) { this.text = text }
  ${early ? "" : `setTimeout(() => { voices = ${JSON.stringify(voices)}; listeners.forEach(f => f()) }, ${delay})`}
`

export const wait = ms => new Promise(r => setTimeout(r, ms))

// Order-insensitive: key order carries no meaning in JSON.
const stable = v =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x)

// A y4m of a QR code, for Chrome's fake camera. Uncompressed and planar, so
// it can be written straight from the module grid: Y is 0 or 255, and the
// colour planes are a flat 128 for grey.
export const qrVideo = (text, { width = 640, height = 480 } = {}) => {
  const svg = decodeURIComponent(qrDataUrl(text).replace("data:image/svg+xml,", ""))
  const modules = Number(svg.match(/viewBox="0 0 (\d+)/)[1])
  const grid = Array.from({ length: modules }, () => new Array(modules).fill(false))
  for (const [, x, y, run] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(run); i++) grid[Number(y)][Number(x) + i] = true
  }

  // Centred and as large as the frame allows, the way a code held up to a
  // camera fills it.
  const scale = Math.floor(Math.min(width, height) / modules)
  const side = scale * modules
  const left = Math.floor((width - side) / 2)
  const top = Math.floor((height - side) / 2)

  const luma = Buffer.alloc(width * height, 255)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (grid[Math.floor(y / scale)][Math.floor(x / scale)]) {
        luma[(top + y) * width + (left + x)] = 0
      }
    }
  }
  const chroma = Buffer.alloc((width / 2) * (height / 2), 128)

  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F20:1 Ip A1:1 C420\n`)
  const frame = Buffer.concat([Buffer.from("FRAME\n"), luma, chroma, chroma])
  // Chrome loops the file, but only once it has some frames to loop.
  return Buffer.concat([header, ...Array(20).fill(frame)])
}

export const run = async (name, body, { headless = "new", slowMo } = {}) => {
  if (!fs.existsSync(path.join(PUBLIC, "index.js"))) {
    throw new Error("public/ is not built — run `npm run build` first")
  }

  // Netlify Blobs, in memory. The suites drive the real handler rather than a
  // reimplementation of it, so everything the endpoint can get wrong - key
  // shape, size cap, method, 404 - is tested against the code that ships.
  const blobs = new Map()
  const store = {
    get: async key => blobs.get(key) ?? null,
    set: async (key, value) => { blobs.set(key, value) },
  }
  // The notes store, which also lists, and writes only if new when asked to.
  // Its real semantics are checked against Netlify's own local server in
  // test/notes.mjs; this is what lets the suites see what a page sent.
  const noteBlobs = new Map()
  const notesStore = {
    list: async ({ prefix = "" } = {}) => ({
      blobs: [...noteBlobs.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key, etag: "" })),
      directories: [],
    }),
    set: async (key, value, { onlyIfNew } = {}) => {
      if (onlyIfNew && noteBlobs.has(key)) return { modified: false }
      noteBlobs.set(key, value)
      return { modified: true }
    },
  }

  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith("/api/")) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const request = new Request(`http://localhost${req.url}`, {
        method: req.method,
        body: body.length ? body : undefined,
      })
      const reply = req.url.startsWith("/api/notes/")
        ? await handleNotes(request, notesStore)
        : await handle(request, store)
      res.writeHead(reply.status, Object.fromEntries(reply.headers))
      return res.end(Buffer.from(await reply.arrayBuffer()))
    }
    // Strip the query before anything else: `/?pair=<key>` is the root, and
    // treating it as a path asks the filesystem to read a directory.
    const asked = req.url.split("?")[0]
    const rel = asked === "/" ? "/index.html" : asked
    let file = path.join(PUBLIC, rel)
    // Mirror the SPA rule in netlify.toml: a path with no file behind it and
    // no extension is a route, and gets the app. Without this the language
    // paths cannot be tested at all.
    if (!fs.existsSync(file) && !path.extname(rel)) file = path.join(PUBLIC, "index.html")
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end() }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" })
    res.end(fs.readFileSync(file))
  })
  await new Promise(r => server.listen(0, r))
  const base = `http://localhost:${server.address().port}`
  const browser = await puppeteer.launch({
    executablePath: chrome(), headless, slowMo, args: ["--no-sandbox"],
  })
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), "palabras-"))

  let failed = 0
  const check = (label, actual, expected) => {
    const ok = stable(actual) === stable(expected)
    if (!ok) failed++
    console.log(`  ${ok ? "✓" : "✗"} ${label}` +
      (ok ? "" : `\n      expected ${stable(expected)}\n      actual   ${stable(actual)}`))
  }

  // Every page starts from a clean slate: pages in one browser share an
  // origin's storage, and a previous block's progress will leak otherwise.
  const open = async ({ stub, seed, scheme, viewport, path = "/", key = storageKey, local } = {}) => {
    const page = await browser.newPage()
    await page.setViewport(viewport ?? { width: 390, height: 844, deviceScaleFactor: 2 })
    // THROTTLE=4 runs the page on a slower CPU, as a loaded runner does.
    if (process.env.THROTTLE) await (await page.createCDPSession()).send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.THROTTLE) })
    if (scheme) await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }])
    if (stub) await page.evaluateOnNewDocument(stub)
    page.errors = []
    page.on("pageerror", e => page.errors.push(String(e)))
    await page.goto(base + path, { waitUntil: "networkidle0" })
    await page.evaluate(() => localStorage.clear())
    if (seed) await page.evaluate((k, s) => localStorage.setItem(k, JSON.stringify(s)), key, seed)
    if (local) await page.evaluate(entries => { for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v) }, local)
    // Navigate again rather than reload: a pairing link takes itself back out
    // of the address bar once adopted, so reloading would land on the stripped
    // URL and the second run would see no link at all.
    await page.goto(base + path, { waitUntil: "networkidle0" })

    page.text = sel => page.$eval(sel, e => e.textContent).catch(() => null)
    page.tap = async sel => { await page.click(sel); await wait(90) }
    // Close the panel by tapping the exposed part of the backdrop, rather than
    // its centre. The backdrop fills the viewport but the panel is a bottom
    // sheet sitting on top of it, and the sheet has grown past halfway - so a
    // click at the centre lands on the panel and does nothing, silently. Aim
    // where a reader would: the gap above it.
    page.dismiss = async () => {
      const y = await page.evaluate(() =>
        Math.round((document.querySelector(".panel")?.getBoundingClientRect().top ?? innerHeight) / 2))
      await page.mouse.click(Math.round(page.viewport().width / 2), y)
      await wait(90)
    }
    page.stored = (which = key) => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? "null"), which)
    page.spoken = () => page.evaluate(() => window.__spoken.filter(u => u.text.trim() !== ""))
    page.byText = async (sel, label) => {
      for (const h of await page.$$(sel)) {
        // A row that carries a figure beside its label (`.panel-label`) is
        // found by the label alone, so the figure can change without the lookup.
        if (await h.evaluate(e => (e.querySelector(".panel-label") ?? e).textContent) === label) return h
      }
      throw new Error(`no ${sel} labelled "${label}"`)
    }
    return page
  }

  console.log(`\n${name}`)
  let threw = false
  try {
    await body({ base, browser, check, open, downloads, blobs, noteBlobs })
  } catch (e) {
    failed++
    threw = true
    console.log(`  ✗ suite threw: ${e.message}`)
  } finally {
    await browser.close()
    server.close()
  }
  return { failed, threw }
}
