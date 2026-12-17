import fs from "fs"
import path from "path"
import { REPO, VOICES, formatVersion, speechStub, storageKey, wait } from "./harness.mjs"
import { parseCsv } from "../../tools/deck-source.mjs"

export const name = "The verb drills"

const VERBS = "flashcards.verbs.v1"

// Read from the CSVs the generator reads, so the suite follows the bank and
// the table rather than restating them.
const rows = file => parseCsv(fs.readFileSync(path.join(REPO, file), "utf-8")).slice(1).filter(r => r.length > 1)
const table = new Map(rows("data/es-verbs.csv").map(([inf, tense, person, form]) => [`${inf}.${tense}.${person}`, form]))
const corpus = rows("data/es-paraphrase.csv").map(
  ([id, prompt, model, verb, tense, person, trap, against]) =>
    ({ id, prompt, model, verb, tense, person, trap, against }))

// Every item the tense shift yields, so a seed can put them all behind us and
// leave the person shift at the front of the session.
const shiftSlugs = () => {
  const out = new Set()
  for (const s of bank) for (const t of ["present", "preterite", "imperfect"]) {
    if (t !== s.tense) out.add(`${s.infinitive}.${t}`)
  }
  return [...out]
}

// As the page names a person, `→ nosotros`.
const PRONOUNS = { yo: "1s", tú: "2s", él: "3s", nosotros: "1p", ellos: "3p" }

// And every item the person shift yields, for a seed that leaves the
// paraphrase prompts at the front.
const personSlugs = () => {
  const out = new Set()
  for (const s of bank.filter(s => s.personShift)) for (const p of Object.values(PRONOUNS)) {
    if (p !== s.person) out.add(`person.${s.infinitive}.${s.tense}.${p}`)
  }
  return [...out]
}

// The por / para bank, by the English it asks, which is unique to a row even
// where two rows share their Spanish.
const porPara = rows("data/es-por-para.csv").map(([text, english, item]) => {
  const [, before, answer, after] = text.match(/^(.*)\[(.*)\](.*)$/)
  return { before, answer, after, english, item, slug: `porpara.${item}`, full: before + answer + after }
})
const porParaSlugs = () => [...new Set(porPara.map(r => r.slug))]
const otherWord = w => w === "por" ? "para" : "por"

// Error correction's items are its kinds, so there are six and they are
// named rather than derived.
const errorSlugs = ["regularised", "strong-weak", "strong-imperfect", "boot", "orthographic", "stem-ir"]
  .map(k => `error.${k}`)

// The trigger sentences (#230, #241), read from the CSVs the generator reads:
// the triggers, for their mood, group and reason, and the sentences, which
// name a verb and a person but never the form. Their items are a verb and a
// person, for the nine most common verbs whose whole subjunctive the coverage
// says drill: worked out here from the coverage and the deck's ranking, not
// restated, so the suite follows the bank.
const triggerBank = new Map(rows("data/es-triggers.csv").map(([trigger, mood, group, reason]) => [trigger, { trigger, mood, group, reason }]))
const triggers = rows("data/es-trigger-sentences.csv").map(([trigger, verb, person, text]) => {
  const [before, after] = text.split("___")
  return { ...triggerBank.get(trigger), verb, person, before, after, plain: before + after }
})
const GROUP_LABELS = {
  "wish": "wish or request", "doubt": "doubt or denial", "emotion": "emotion", "judgment": "impersonal judgment",
  "purpose-time": "purpose, condition or future time", "certainty": "belief or certainty", "fact": "a fact or a reason",
}
const moodVerbs = () => {
  const cells = rows("data/es-verb-coverage.csv").filter(([, , tense]) => tense === "subjunctive")
  const verbs = [...new Set(cells.map(([inf]) => inf))].filter(inf => {
    const row = cells.filter(([i]) => i === inf)
    return row.length === 5 && row.every(c => c[7] === "drill")
  })
  return verbs.sort((a, b) => (deckRank.get(a) ?? Infinity) - (deckRank.get(b) ?? Infinity)).slice(0, 9)
}
const moodSlugs = () => moodVerbs().flatMap(v => Object.values(PRONOUNS).map(p => `mood.${v}.${p}`))

const bank = rows("data/es-sentences.csv").map(([text, infinitive, tense, person, personShift]) => {
  const [, before, form, after] = text.match(/^(.*)\[(.*)\](.*)$/)
  return { plain: before + form + after, before, after, infinitive, tense, person, personShift: personShift === "yes" }
})

// Where the deck ranks a verb, which is the order a verb's shifts are first
// met in (#51). The deck writes `ir(se)` where the table writes `ir`.
const deckRank = new Map(rows("data/es-1000.csv").map(([rank, , word]) => [word.replace(/\(se\)$/, ""), Number(rank)]))
const byFrequency = sentences =>
  sentences.map((s, i) => [s, i]).sort(([a, i], [b, j]) =>
    (deckRank.get(a.infinitive) ?? Infinity) - (deckRank.get(b.infinitive) ?? Infinity) || i - j).map(([s]) => s)

// Items put far behind us: met, at the top box, and not due for a month.
const later = Date.now() + 30 * 86400000
const behind = slugs => ({
  version: formatVersion(), language: "verbs", deck: "none",
  cards: slugs.map(slug =>
    ({ slug, box: 5, seen: 3, missed: 0, lapses: 0, direction: "recognition", due: later })),
})

// A session takes its new items from each kind in turn (#65), so a page that
// has not been used is a mix of kinds and these suites, which read a shift off
// every question, cannot tell what they are being asked. Everything but the
// tense shifts is put behind us, so a first session is shifts alone, as it was
// before the kinds were interleaved.
const shiftsOnly = () => behind([
  ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(), ...corpus.map(c => `paraphrase.${c.id}`),
])

// What the page is asking, and what the answer to it is. A pronoun is a
// person shift and holds the tense; anything else is a tense, and holds the
// person.
const asked = async page => {
  const plain = await page.text(".verb-sentence")
  const target = (await page.text(".verb-target")).replace(/^→ /, "")
  const s = bank.find(s => s.plain === plain)
  const person = PRONOUNS[target]
  const [tense, slug] = person
    ? [s.tense, `person.${s.infinitive}.${s.tense}.${person}`]
    : [target, `${s.infinitive}.${target}`]
  const form = table.get(`${s.infinitive}.${tense}.${person ?? s.person}`)
  return { ...s, target, form, slug, full: s.before + form + s.after }
}

const answer = async (page, typed) => {
  await page.type(".verb-answer", typed)
  await page.tap(".grade")
}

const next = page => page.tap(".grade")

export default async ({ check, open, blobs }) => {
  const page = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly() })
  await page.waitForSelector(".verb-sentence")
  await wait(400)

  // --- the first item is the most common verb's first sentence, moved ---
  const first = await asked(page)
  const opens = byFrequency(bank)[0]
  check("asks the most common verb's first sentence", first.plain, opens.plain)
  check("into a tense it is not in", first.target !== opens.tense, true)
  check("with the box where the verb goes",
    [await page.text(".verb-before"), await page.text(".verb-after")], [first.before, first.after])

  // --- a right answer grades GotIt ---
  await answer(page, first.form)
  check("a right answer shows the sentence moved", await page.text(".milestone"), `✓ ${first.full}`)
  check("with nothing to add, since the prompt named the tense", await page.text(".verb-note"), null)

  // Not the items `shiftsOnly` put behind us, which were met three times.
  const answered = stored => stored.cards.filter(c => c.seen < 3)
  let stored = await page.stored()
  check("and is written under the page's own key", answered(stored).length, 1)
  check("keyed by verb and tense, not by sentence", answered(stored)[0].slug, first.slug)
  check("graded as got", answered(stored)[0].missed, 0)
  check("through the same codec as everything else", stored.version, formatVersion())
  check("naming its own namespace", stored.language, "verbs")

  // The whole architectural claim: one scheduler, two pages, separate
  // histories. If the flashcards moved, the pages are not separate.
  check("with the flashcards untouched", await page.stored(storageKey), null)

  // --- accents are not the thing being drilled ---
  // The session is spread so that one verb is never asked twice running
  // (#51), so the first accented form is a question or two along. Answered
  // rightly until it arrives.
  await next(page)
  let item = await asked(page)
  for (let i = 0; i < 5 && !/[áéíóú]/.test(item.form); i++) {
    await answer(page, item.form)
    await next(page)
    item = await asked(page)
  }
  check("an item comes with an accent to leave off", /[áéíóú]/.test(item.form), true)
  await answer(page, item.form.normalize("NFD").replace(/[́]/g, ""))
  check("an unaccented answer counts", await page.text(".milestone"), `✓ ${item.full}`)
  check("and the accent is shown", await page.text(".verb-accent"), `right — ${item.form}`)
  stored = await page.stored()
  check("graded as got, not missed", stored.cards.find(c => c.slug === item.slug)?.missed, 0)

  // --- a wrong answer grades Again, and comes round again ---
  await next(page)
  const missed = await asked(page)
  await answer(page, "nada")
  check("a wrong answer shows the right one", await page.text(".milestone"), `✗ ${missed.full}`)
  check("echoing back what was typed", await page.text(".verb-attempt"), "you wrote — nada")
  check("and marking the box it was typed into",
    await page.$eval(".verb-answer", e => e.className.includes("wrong")), true)
  stored = await page.stored()
  check("graded as missed", stored.cards.find(c => c.slug === missed.slug)?.missed, 1)

  // Answered rightly until the miss is asked again, which the scheduler's
  // requeue promises within the session.
  let again = null
  for (let i = 0; i < 10 && !again; i++) {
    await next(page)
    item = await asked(page)
    if (item.slug === missed.slug) again = item
    else await answer(page, item.form)
  }
  check("the missed item comes round again", again?.slug, missed.slug)
  check("asking a different sentence", again && again.plain !== missed.plain, true)

  // --- a new session is built from what was saved ---
  // Answered first, or it is still at box 0 and rightly asked first again.
  if (again) await answer(page, again.form)
  await page.evaluate(() => { location.reload() })
  await page.waitForSelector(".verb-sentence")
  await wait(400)
  stored = await page.stored()
  const reopened = await asked(page)
  check("a new session asks nothing already answered and not yet due",
    stored.cards.some(c => c.slug === reopened.slug), false)
  check("no page errors", page.errors, [])
  await page.close()

  // --- one pairing key, both pages ---
  const paired = await open({ path: "/verbs", key: VERBS })
  await paired.waitForSelector(".verb-sentence")
  await wait(500)
  const shared = await paired.evaluate(() => localStorage.getItem("flashcards.sync-key"))
  check("the pairing key is the one the flashcards use",
    /^[a-z0-9]{32}$/.test(shared ?? ""), true)
  check("and the drills are their own blob beside them",
    [...blobs.keys()].includes(`${shared}.verbs`), true)
  check("which is not the flashcards' blob",
    [...blobs.keys()].includes(`${shared}.es`), false)
  check("no page errors", paired.errors, [])
  await paired.close()

  // --- the keyboard, for a drill that is mostly typing ---
  const keys = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly() })
  await keys.waitForSelector(".verb-sentence")
  await wait(400)
  const typed = await asked(keys)
  const pips = await keys.$$eval(".pip", els => els.length)
  check("a pip for every question in the session", pips, 20)
  check("none of them done yet",
    await keys.$$eval(".pip.done", els => els.length), 0)

  await keys.type(".verb-answer", typed.form)
  await keys.keyboard.press("Enter")
  await wait(150)
  check("enter checks the answer", await keys.text(".milestone"), `✓ ${typed.full}`)
  check("filling a pip", await keys.$$eval(".pip.done", els => els.length), 1)
  await keys.keyboard.press("Enter")
  await wait(150)
  // Not by the sentence: two items of the same verb draw on the same
  // sentences, so only the target moves. The cleared verdict is the proof.
  const next2 = await asked(keys)
  check("and enter again moves on", await keys.text(".milestone"), null)
  check("to the next item", next2.slug !== typed.slug, true)

  // Status, not a control: the study page's ••• opens a panel, this says
  // whether the server has it.
  // An empty box is not an answer. Enter is mapped and the box is focused from
  // the moment a question arrives, so without the guard a stray one marks the
  // item missed before it has been read.
  const untouched = await asked(keys)
  check("nothing typed, so nothing to check",
    await keys.$eval(".grade", e => e.disabled), true)
  await keys.keyboard.press("Enter")
  await wait(200)
  check("and enter does not grade it either",
    (await keys.stored())?.cards?.some(c => c.slug === untouched.slug) ?? false, false)
  // Not that the question is still up — it would be either way, with a verdict
  // under it. That there is no verdict is what tells them apart.
  check("and says nothing about an answer nobody gave",
    await keys.text(".milestone"), null)
  // A space is not an answer either. Cleared with the keyboard rather than by
  // setting `value`, which React would not hear and which would leave the
  // model holding whitespace the box no longer shows.
  await keys.type(".verb-answer", "  ")
  // Which was vacuous for as long as the space was stopped before reaching
  // the box: nothing was typed, and nothing is not an answer.
  check("spaces can be typed into the box", await keys.$eval(".verb-answer", e => e.value), "  ")
  check("nor is whitespace", await keys.$eval(".grade", e => e.disabled), true)
  await keys.keyboard.press("Backspace")
  await keys.keyboard.press("Backspace")

  // The box is focused on arrival and again on every question, so typing can
  // start without aiming at it - and so no button is holding focus when the
  // next Enter lands.
  check("the answer box has focus to begin with",
    await keys.evaluate(() => document.activeElement?.className.includes("verb-answer")), true)
  // Nothing here can type on an iPhone, so what is checked is that the box
  // asks: `spellCheck` alone leaves Safari free to rewrite a right answer.
  check("and asks iOS not to autocorrect what is typed into it",
    await keys.$eval(".verb-answer", e => e.getAttribute("autocorrect")), "off")
  // Read back as the property and not only the attribute: that is the
  // browser having understood it, which is what the keyboard asks.
  check("and tells the keyboard that Enter checks it",
    await keys.$eval(".verb-answer", e => [e.getAttribute("enterkeyhint"), e.enterKeyHint]), ["go", "go"])

  // Autocorrect is a separate attribute and was done first. This one is
  // autofill: without it the phone offers stored contacts and addresses for a
  // box that wants a verb. Read as the property too, since that is the browser
  // having understood it.
  check("and asks the browser not to autofill it",
    await keys.$eval(".verb-answer", e => [e.getAttribute("autocomplete"), e.autocomplete]), ["off", "off"])

  // Tapping a button leaves it focused, and a focused button takes Enter as a
  // click. Without that being stopped this grades the next question unseen.
  const before = await asked(keys)
  // Something typed, or the button is disabled and there is no tap to test.
  await keys.type(".verb-answer", "nada")
  await keys.tap(".grade")
  await keys.keyboard.press("Enter")
  await wait(200)
  const after = await asked(keys)
  check("a tapped button does not take the next Enter as well",
    after.slug !== before.slug, true)
  check("landing one question on, not two",
    (await keys.stored()).cards.filter(c => c.seen > 0 && c.seen < 3).length, 2)
  // Tapped through, which is how a phone is used with the keyboard down:
  // Enter keeps focus in the box on its own, so it proves nothing here.
  await keys.type(".verb-answer", "nada")
  await keys.tap(".grade")
  await keys.tap(".grade")
  check("tapping Check and then Next leaves the box focused",
    await keys.evaluate(() => document.activeElement?.className.includes("verb-answer")), true)
  // The box is read-only once the answer is showing, and the echo is what was
  // checked: typing into a focused box afterwards must change neither.
  await keys.type(".verb-answer", "nada")
  await keys.tap(".grade")
  const echo = () => keys.text(".verb-attempt")
  const readOnly = () => keys.$eval(".verb-answer", e => e.readOnly)
  check("the box is read-only once checked", await readOnly(), true)
  check("and still holds focus, which is what guards the next Enter",
    await keys.evaluate(() => document.activeElement?.className.includes("verb-answer")), true)
  const echoed = await echo()
  await keys.keyboard.type("XYZ")
  check("typing after the check does not change the box",
    await keys.$eval(".verb-answer", e => e.value), "nada")
  check("nor the echo", await echo(), echoed)
  await keys.tap(".grade")
  check("and the next question's box is editable again", await readOnly(), false)
  check("and focused", await keys.evaluate(() => document.activeElement?.className.includes("verb-answer")), true)
  // The top bar is for the session; everything else is behind the dots, as
  // on the cards. Both are anchors: a page change is a page load here.
  check("nothing but pips and the dots in the top bar",
    await keys.$$eval(".topbar > *", es => es.map(e => e.className)), ["pips", "panel-toggle"])
  await keys.tap(".panel-toggle")
  // Same row as on the cards, in the same place, so the menu keeps its shape.
  check("the menu says the drills are Spanish only, as a row that does nothing",
    [await keys.text(".setting-label"), await keys.text(".setting-value"), await keys.$(".setting-select")],
    ["Language", "Spanish only", null])
  check("the menu points only to where pairing is, the way back being the tab bar",
    await keys.$$eval("a.panel-item", es => es.map(e => e.getAttribute("href"))), ["/?sync"])
  check("and the Vocab tab goes back to the cards",
    await keys.$eval("a.tab", e => [e.tagName, e.getAttribute("href")]), ["A", "/"])
  // "Backed up", not "synced": a key is made on first run, so it never meant
  // that anything else shares this.
  check("saying what the server has, not who else has it",
    await keys.text(".panel-note"), "Backed up")
  await keys.dismiss()

  check("no page errors", keys.errors, [])
  await keys.close()

  // --- the person shift: the same sentences, the tense held still ---
  // Everything but the person shifts is put behind us so the session opens on the most
  // common verb's first sentence marked for a person shift, moved into the
  // first person it is not already in.
  const persons = await open({ path: "/verbs", key: VERBS, seed: behind([
    ...shiftSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(), ...corpus.map(c => `paraphrase.${c.id}`),
  ]) })
  await persons.waitForSelector(".verb-sentence")
  await wait(400)

  const opening = byFrequency(bank).find(s => s.personShift)
  const moved = await asked(persons)
  check("asks the first sentence marked for it", moved.plain, opening.plain)
  check("into a person it is not in, named by a pronoun",
    PRONOUNS[moved.target] !== undefined && PRONOUNS[moved.target] !== opening.person, true)
  check("with the box where the verb goes",
    [await persons.text(".verb-before"), await persons.text(".verb-after")], [moved.before, moved.after])

  await answer(persons, moved.form)
  check("a right answer shows the sentence moved", await persons.text(".milestone"), `✓ ${moved.full}`)
  stored = await persons.stored()
  let personCard = stored.cards.find(c => c.slug === moved.slug)
  check("keyed by verb, tense and person, in its own space", moved.slug.startsWith("person."), true)
  check("graded as got", personCard?.missed, 0)
  check("and crediting no tense-shift item",
    stored.cards.filter(c => !c.slug.startsWith("person.") && c.seen !== 3).length, 0)

  await next(persons)
  const personMissed = await asked(persons)
  await answer(persons, "nada")
  check("a wrong answer shows the right one", await persons.text(".milestone"), `✗ ${personMissed.full}`)
  stored = await persons.stored()
  check("graded as missed", stored.cards.find(c => c.slug === personMissed.slug)?.missed, 1)

  // Comes round again within the session, and from a different sentence:
  // the pool is why the bank needs four marked rows in four persons per
  // verb and tense (#118).
  let personAgain = null
  for (let i = 0; i < 10 && !personAgain; i++) {
    await next(persons)
    item = await asked(persons)
    if (item.slug === personMissed.slug) personAgain = item
    else await answer(persons, item.form)
  }
  check("the missed item comes round again", personAgain?.slug, personMissed.slug)
  check("asking a different sentence", personAgain && personAgain.plain !== personMissed.plain, true)
  check("no page errors", persons.errors, [])
  await persons.close()

  // --- por / para: a preposition in the gap, the English saying which ---
  // Everything else is put behind us, so the session is the por / para items
  // and nothing else, and a miss is requeued among them.
  const pp = await open({ path: "/verbs", key: VERBS,
    seed: behind([...shiftSlugs(), ...personSlugs(), ...errorSlugs, ...moodSlugs(), ...corpus.map(c => `paraphrase.${c.id}`)]) })
  await pp.waitForSelector(".verb-sentence")
  await wait(400)
  const ppAsked = async () => {
    const english = await pp.text(".verb-sentence")
    return porPara.find(r => r.english === english)
  }

  // Tapped, by the option's label: there is no box to type into (#38). The
  // keys are the second route, and the loop below takes it, so both are read.
  const tap = async (page, word) => (await page.byText(".grade", word)).tap()
  const press = (page, word) => page.keyboard.press(word === "por" ? "1" : "2")
  const ppFirst = await ppAsked()
  check("asks the bank's first sentence, by its English", ppFirst, porPara[0])
  check("naming the choice rather than a tense", await pp.text(".verb-target"), "→ por / para")
  check("with an empty gap where the preposition goes, and no box",
    [await pp.text(".verb-before"), await pp.text(".verb-after"),
     await pp.$eval(".verb-gap", e => e.textContent), await pp.$(".verb-answer")],
    [ppFirst.before, ppFirst.after, "", null])
  check("two buttons, por then para",
    await pp.$$eval(".grade", es => es.map(e => e.textContent)), ["por", "para"])

  await tap(pp, ppFirst.answer)
  check("the gap shows the word", await pp.text(".verb-gap"), ppFirst.answer)
  check("a right answer shows the Spanish filled in", await pp.text(".milestone"), `✓ ${ppFirst.full}`)
  // The grade lands a tick after the tap, which is when the clock answers.
  await wait(200)
  stored = await pp.stored()
  check("keyed by the contrast, not the sentence",
    stored.cards.filter(c => c.seen !== 3).map(c => [c.slug, c.missed]), [[ppFirst.slug, 0]])

  await next(pp)
  const ppMissed = await ppAsked()
  check("the next item is the next contrast", ppMissed.slug !== ppFirst.slug, true)
  await tap(pp, otherWord(ppMissed.answer))
  check("the gap shows the right word and is marked wrong",
    [await pp.text(".verb-gap"), await pp.$eval(".verb-gap", e => e.classList.contains("wrong"))], [ppMissed.answer, true])
  check("once graded only Next is left to tap",
    await pp.$$eval(".grade", es => es.map(e => e.textContent)), ["Next"])
  check("the other preposition is wrong", await pp.text(".milestone"), `✗ ${ppMissed.full}`)
  await wait(200)
  stored = await pp.stored()
  check("and graded as missed", stored.cards.find(c => c.slug === ppMissed.slug)?.missed, 1)

  let ppAgain = null
  for (let i = 0; i < 6 && !ppAgain; i++) {
    await next(pp)
    const r = await ppAsked()
    if (r.slug === ppMissed.slug) ppAgain = r
    else await press(pp, r.answer)
  }
  check("the missed contrast comes round again", ppAgain?.slug, ppMissed.slug)
  check("asking the next sentence of its pool",
    ppAgain?.english, porPara.filter(r => r.slug === ppMissed.slug)[1].english)
  check("no page errors", pp.errors, [])
  await pp.close()
  // --- error correction: a sentence broken on purpose ---
  // The shifts and por / para are put behind us, so the session is the six
  // kinds and the paraphrase, which is arranged so that no family is a block
  // of it (#109): the kinds come first, most of them, with a prompt among them
  // where the spread finds a pair alike. Passed, a prompt moves on by itself.
  // The sentence on screen is not in the bank - its verb is broken - so it
  // is found by the words either side of the box.
  const fixing = await open({ path: "/verbs", key: VERBS, seed: behind([...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...moodSlugs()]) })
  await fixing.waitForSelector(".verb-sentence, .verb-prompt")
  await wait(400)

  const passParaphrase = async () => {
    if (await fixing.$(".verb-sentence")) return
    await fixing.tap(".grade")
    await (await fixing.byText(".grade", "Got it")).click()
    await wait(200)
  }
  await passParaphrase()

  // A subjectless sentence is shown with a pronoun in front, so the bank
  // sentence is the one whose words either side match once it is taken off.
  const broken = async () => {
    const shown = await fixing.text(".verb-sentence")
    const before = await fixing.text(".verb-before") ?? "", after = await fixing.text(".verb-after") ?? ""
    const s = bank.find(s => s.after === after &&
      (s.before === before || Object.entries(PRONOUNS).some(([p, code]) => code === s.person && `${p} ${s.before}` === before)))
    const tense = (await fixing.text(".verb-target")).replace(/^→ fix it · /, "")
    const form = table.get(`${s.infinitive}.${tense}.${s.person}`)
    return { shown, typo: shown.slice(before.length, shown.length - after.length), form, full: before + form + after }
  }

  const opening1 = await broken()
  check("asks a sentence the bank does not have", bank.some(s => s.plain === opening1.shown), false)
  check("naming the tense, and that it wants fixing", await fixing.text(".verb-target"), "→ fix it · present")
  check("broken as the first kind breaks it", opening1.shown, "yo teno mucho trabajo")
  check("with the person said, outside the box", await fixing.text(".verb-before"), "yo ")
  check("and saying nothing yet of what is wrong", await fixing.text(".verb-note"), null)
  await answer(fixing, opening1.form)
  check("a right fix shows the sentence mended", await fixing.text(".milestone"), `✓ ${opening1.full}`)
  check("and then says what the mistake was", await fixing.text(".verb-note"),
    "an irregular verb, conjugated as though it were regular")
  stored = await fixing.stored()
  check("keyed by the kind, not the verb",
    stored.cards.filter(c => c.slug.startsWith("error.")).map(c => [c.slug, c.missed]), [["error.regularised", 0]])

  // The one that forgiveness makes dangerous: typed back as shown, it must
  // be wrong. The generator refuses every error that differs from its fix
  // only by an accent, which is what makes this hold for every item.
  await next(fixing)
  await passParaphrase()
  const retyped = await broken()
  await answer(fixing, retyped.typo)
  check("the error typed back unchanged is wrong", await fixing.text(".milestone"), `✗ ${retyped.full}`)
  check("and the mistake is named then too", (await fixing.text(".verb-note")) !== null, true)
  stored = await fixing.stored()
  // Whichever kind it was: the paraphrase is arranged, not left as a block of
  // one family, so the order the kinds come in is the spread's and not this
  // test's to know (#109).
  const missedKind = stored.cards.filter(c => c.slug.startsWith("error.")).find(c => c.missed === 1)?.slug
  check("graded as missed", missedKind !== undefined, true)

  // A missing accent is still not the mistake being drilled. Some kind has
  // one, and is met within the session.
  let accented = null
  for (let i = 0; i < 12 && !accented; i++) {
    await next(fixing)
    await passParaphrase()
    const b = await broken()
    if (/[áéíóú]/.test(b.form)) accented = b
    else await answer(fixing, b.form)
  }
  check("a fix has an accent to leave off", accented !== null, true)
  await answer(fixing, accented.form.normalize("NFD").replace(/[́]/g, ""))
  check("and a fix without it counts", await fixing.text(".verb-accent"), `right — ${accented.form}`)

  // The missed kind comes round again, as a different sentence. Answered
  // rightly until it does; its `seen` moving to 2 is what says it was asked.
  const seenOf = async slug => (await fixing.stored()).cards.find(c => c.slug === slug)?.seen
  let fixAgain = null
  await next(fixing)
  for (let i = 0; i < 12 && !fixAgain; i++) {
    // The miss may be requeued behind a paraphrase prompt.
    if (!(await fixing.$(".verb-sentence"))) {
      await passParaphrase()
      continue
    }
    const b = await broken()
    await answer(fixing, b.form)
    if (await seenOf(missedKind) === 2) fixAgain = b
    else await next(fixing)
  }
  check("the missed kind comes round again", fixAgain !== null, true)
  check("asking a different sentence", fixAgain && fixAgain.shown !== retyped.shown, true)
  check("no page errors", fixing.errors, [])
  await fixing.close()

  // --- the trigger frames (#230): a mood decided by what comes before the gap ---
  // Everything else is put behind us, so a session is the frames alone.
  const mood = await open({ path: "/verbs", key: VERBS, seed: behind([
    ...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...corpus.map(c => `paraphrase.${c.id}`),
  ]) })
  await mood.waitForSelector(".verb-answer")
  await wait(400)

  // What the page is asking: the sentence either side of the blank, the hint
  // the infinitive alone, and the answer is the table's cell for the mood.
  // The sentence is found by its words, and its verb and person are the
  // sentence's own, so the page is checked against the data and not against
  // itself.
  const moodAsked = async p => {
    const before = await p.text(".verb-before"), after = await p.text(".verb-after")
    const infinitive = (await p.text(".verb-target")).replace(/^→ /, "")
    const t = triggers.find(t => t.before.trim() === before.trim() && t.after.trim() === (after ?? "").trim() && t.verb === infinitive)
    const form = t && table.get(`${infinitive}.${t.mood === "subjunctive" ? "subjunctive" : "present"}.${t.person}`)
    return { before, after, infinitive, person: t?.person, t, form, slug: `mood.${infinitive}.${t?.person}`,
      full: t && `${t.before}${form}${t.after}` }
  }

  const q1 = await moodAsked(mood)
  check("a sentence is one from the bank, its blank the verb it names", q1.t !== undefined, true)
  check("asks one of the nine verbs, its infinitive alone as the hint", moodVerbs().includes(q1.infinitive), true)
  check("the hint does not name the mood", (await mood.text(".verb-target")).includes("subjunctive"), false)
  check("the heading says nothing of the answer", await mood.text(".verb-sentence"), "Complete the sentence")

  // A right answer, whichever mood the trigger demands, says why.
  await answer(mood, q1.form)
  check("a right answer shows the sentence filled in", await mood.text(".milestone"), `✓ ${q1.full}`)
  check("and says what kind of meaning it was",
    await mood.text(".verb-note"), `${GROUP_LABELS[q1.t.group]} · ${q1.t.reason}`)
  let stored2 = await mood.stored()
  check("graded under the verb and person", stored2.cards.find(c => c.slug === q1.slug)?.missed, 0)

  // Walk on until a subjunctive trigger turns up, and answer it with the
  // indicative: `vienen` for `vengan`.
  let wrongOne = null
  for (let i = 0; i < 12 && !wrongOne; i++) {
    await next(mood)
    const q = await moodAsked(mood)
    if (q.t.mood === "subjunctive") wrongOne = q
    else await answer(mood, q.form)
  }
  check("a subjunctive trigger comes up within a dozen", wrongOne !== null, true)
  const indicative = table.get(`${wrongOne.infinitive}.present.${wrongOne.person}`)
  check("whose present form is not its subjunctive", indicative !== wrongOne.form, true)
  await answer(mood, indicative)
  check("the indicative is marked wrong and the subjunctive shown",
    await mood.text(".milestone"), `✗ ${wrongOne.full}`)
  check("echoing what was typed", await mood.text(".verb-attempt"), `you wrote — ${indicative}`)
  check("with the reason", await mood.text(".verb-note"),
    `${GROUP_LABELS[wrongOne.t.group]} · ${wrongOne.t.reason}`)
  stored2 = await mood.stored()
  check("graded Again", stored2.cards.find(c => c.slug === wrongOne.slug)?.missed, 1)

  // Come round again, with a different trigger over the same cell.
  let round = null
  for (let i = 0; i < 12 && !round; i++) {
    await next(mood)
    const q = await moodAsked(mood)
    if (q.slug === wrongOne.slug) round = q
    else await answer(mood, q.form)
  }
  check("the miss comes round again within the session", round?.slug, wrongOne.slug)
  check("with another sentence", round && round.t.plain !== wrongOne.t.plain, true)
  check("no page errors", mood.errors, [])
  await mood.close()

  // --- what a session moved (#146) ---
  // Every item far off at box 5 but one paraphrase at box 3 and due, so the
  // session is that one item and the done screen has a session to describe.
  const lone = await open({ path: "/verbs", key: VERBS, seed: {
    version: formatVersion(), language: "verbs", deck: "none",
    cards: [...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(),
            ...corpus.map(r => `paraphrase.${r.id}`)].map(slug => slug === `paraphrase.${corpus[0].id}`
      ? { slug, box: 3, seen: 2, missed: 0, lapses: 0, direction: "recognition", due: Date.now() - 86400000 }
      : { slug, box: 5, seen: 8, missed: 0, lapses: 0, direction: "recognition", due: Date.now() + 9 * 86400000 }),
  } })
  await lone.waitForSelector(".verb-prompt")
  check("a done screen says nothing moved before anything has", await lone.$(".moved"), null)
  await lone.tap(".grade")
  await (await lone.byText(".grade", "Got it")).click()
  await lone.waitForSelector(".done-title")
  await wait(200)
  check("and afterwards what the session did to the ladder", await lone.text(".moved"), "1 climbed a box")
  check("no page errors", lone.errors, [])
  await lone.close()

  // --- what is next, when there is nothing now ---
  // As the cards do. Everything at box 5 and far from due, so the session is
  // empty on arrival and the page can only say when something comes back.
  const far = Date.now() + 9 * 86400000
  const settled = await open({ path: "/verbs", key: VERBS, seed: {
    version: formatVersion(), language: "verbs", deck: "none",
    cards: [...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(),
            ...corpus.map(r => `paraphrase.${r.id}`)].map(slug =>
      ({ slug, box: 5, seen: 8, missed: 0, lapses: 0, direction: "recognition", due: far })),
  } })
  await settled.waitForSelector(".done-title")
  await wait(300)
  check("with nothing to do, it says when there will be",
    await settled.text(".done-stats"), "Nothing due for another 9 days.")
  check("and does not promise a review as well",
    await settled.$(".next-due"), null)

  // The tab left open past the wait, and brought back to the front (#145).
  // The clock is moved on by hand, as the page would find it a week later.
  await settled.evaluate(() => {
    const Real = Date, shift = 10 * 86400000
    window.Date = class extends Real {
      constructor(...a) { a.length ? super(...a) : super(Real.now() + shift) }
      static now() { return Real.now() + shift }
    }
    Object.defineProperty(document, "visibilityState", { get: () => "visible", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await wait(400)
  check("coming back after the wait, the clock is not stale",
    await settled.text(".done-stats"), "Nothing left to drill.")
  check("and what is now due can be started", /^Start another · \d+ due$/.test(await settled.text(".done-body .grade") ?? ""), true)
  check("no page errors", settled.errors, [])
  await settled.close()

  // --- after the cap, with more due ---
  // Only the tense shift left unseen, which is far more than twenty, so the
  // first session ends at its cap and the page has to offer the rest (#145).
  const capped = await open({ path: "/verbs", key: VERBS, seed: behind([...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(), ...corpus.map(r => `paraphrase.${r.id}`)]) })
  await capped.waitForSelector(".verb-sentence")
  await wait(400)
  for (let i = 0; i < 20; i++) {
    await answer(capped, (await asked(capped)).form)
    await next(capped)
  }
  await capped.waitForSelector(".done-title")
  const offer = await capped.text(".done-body .grade")
  check("a finished session with more to do offers another", offer, "Start another")
  check("with no promise of a later review beside it", await capped.$(".next-due"), null)
  await (await capped.byText(".grade", "Start another")).tap()
  await capped.waitForSelector(".verb-sentence")
  check("and it starts one without a reload", await capped.$(".done-title"), null)
  check("no page errors", capped.errors, [])
  await capped.close()

  // The grade is saved a tick after the click, so wait for the card and not for
  // a fixed time: a loaded runner has taken longer than 250ms, and
  // `THROTTLE=4 node test/browser/run.mjs verbs` shows it. Returns the store
  // as it was found, which lacks the card only if it never came.
  const saved = async (page, slug) => {
    let found = null
    for (let i = 0; i < 40; i++) {
      await wait(100)
      found = await page.stored()
      if (found?.cards?.some(c => c.slug === slug)) break
    }
    return found
  }

  // --- the paraphrase, which nothing can check ---
  // The checked drills are put behind us so the session opens on the corpus;
  // every exercise type shares one queue, and the page tells them apart by
  // which `Answer` they carry rather than by which page they are on.
  const done = await open({ path: "/verbs", key: VERBS, seed: behind([...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs()]) })
  await done.waitForSelector(".verb-prompt")
  await wait(400)

  const opener = corpus[0]
  check("asks the corpus in its own order", await done.text(".verb-prompt"), opener.prompt)
  check("with no sentence to move", await done.text(".verb-sentence"), null)
  check("and nothing given away before the reveal", await done.text(".verb-model"), null)

  await done.tap(".grade")
  check("revealing a model answer, not the answer", await done.text(".verb-model"), opener.model)
  const lines = await done.$$eval(".verb-check", els => els.map(e => e.textContent))
  check("with the rubric that says why it is that",
    lines, [`${opener.verb}, not ${opener.against}`, opener.tense, "third person singular"])

  // Nothing compared it, so the reader says how it went.
  check("and two buttons, because nothing else can grade it",
    (await done.$$(".grade")).length, 2)

  // There is no box to hold focus here, so the tapped Reveal button still has
  // it - and a focused button takes Enter as a click, which would land on
  // Again. Enter means "check or reveal", and there is nothing left to
  // reveal, so it should do nothing at all.
  await done.keyboard.press("Enter")
  await wait(200)
  check("enter on a reveal grades nothing",
    (await done.stored())?.cards?.some(c => c.slug === `paraphrase.${opener.id}`) ?? false, false)
  check("and leaves the answer up", await done.text(".verb-model"), opener.model)
  await (await done.byText(".grade", "Got it")).click()
  stored = await saved(done, `paraphrase.${opener.id}`)
  const graded = stored.cards.find(c => c.slug === `paraphrase.${opener.id}`)
  check("graded under the frozen id", graded?.seen, 1)
  check("as got", graded?.missed, 0)
  check("shares no item with any other drill",
    stored.cards.filter(c => !c.slug.startsWith("paraphrase.") && c.seen < 3).length, 0)
  // The corpus opens on a block of ser / estar prompts, which are one family
  // whichever verb answers them, and a session keeps one family apart
  // wherever it can (#51). So the second question is the first prompt that
  // sets another trap, and the third is the corpus's second row. Checked, so
  // that a reordered corpus fails here and not below.
  const firstTense = corpus.findIndex(r => r.trap === "tense")
  check("the corpus opens as this assumes",
    [corpus[0].trap, corpus[1].trap, firstTense > 1 && firstTense < 20], ["verb", "verb", true])
  const asked2 = [corpus[0], corpus[firstTense], corpus[1]]
  check("and moves straight on, the reveal already read",
    await done.text(".verb-prompt"), asked2[1].prompt)

  // Two taps in one tick, before the first grade can land. The typed side is
  // safe because `Answer` moves to `Compared` at once; this side has to wait
  // for the clock, so `Judging` is what stops the second.
  await done.tap(".grade")
  const twice = asked2[1]
  await done.evaluate(() => {
    const b = [...document.querySelectorAll(".grade")].find(e => e.textContent === "Got it")
    b.click(); b.click()
  })
  stored = await saved(done, `paraphrase.${twice.id}`)
  // A second grade would have landed with the first, but give it the time.
  await wait(150)
  stored = await done.stored()
  check("a double tap grades once, not twice",
    stored.cards.filter(c => c.slug.startsWith("paraphrase.")).map(c => [c.slug, c.seen]).sort(),
    [["paraphrase." + corpus[0].id, 1], ["paraphrase." + twice.id, 1]].sort())
  check("and the next question is the next one",
    await done.text(".verb-prompt"), asked2[2].prompt)

  await done.tap(".grade")
  await (await done.byText(".grade", "Again")).click()
  stored = await saved(done, `paraphrase.${asked2[2].id}`)
  check("a self-graded miss is a miss",
    stored.cards.find(c => c.slug === `paraphrase.${asked2[2].id}`)?.missed, 1)
  check("no page errors", done.errors, [])
  await done.close()

  // --- voice on the drills (#124) ---
  // A checked drill: the button appears only after the answer is shown, never
  // before (it would give the answer away), and speaks the completed sentence,
  // not the prompt. The voice is the one chosen on the cards (shared key),
  // and the fake records exactly what was asked of the engine.
  const speak = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly(), stub: speechStub(), local: { "flashcards.es.accent": "es-ES", "flashcards.es.voice": "Mónica" } })
  await speak.waitForSelector(".verb-sentence")
  await wait(450)
  check("no speaker before the answer is shown", await speak.$(".speak"), null)
  const heard = await asked(speak)
  await answer(speak, heard.form)
  await wait(200)
  check("the speaker appears with the answer", !!(await speak.$(".speak")), true)
  await speak.tap(".speak")
  for (let i = 0; i < 40; i++) { if ((await speak.spoken()).length >= 1) break; await wait(50) }
  const said = (await speak.spoken()).at(-1)
  check("it speaks the completed sentence, not the prompt", said?.text, heard.full)
  check("in the voice chosen on the cards", said?.voice, "Mónica")
  check("in that accent's locale", said?.lang, "es-ES")
  // Same as the cards: a bare `s` while typing would fight the answer box, so
  // it is only a shortcut once the answer is showing.
  await speak.keyboard.press("s")
  for (let i = 0; i < 40; i++) { if ((await speak.spoken()).length >= 2) break; await wait(50) }
  check("s speaks once the answer is showing", (await speak.spoken()).length, 2)
  await (await speak.byText(".grade", "Next")).click()
  await wait(200)
  check("the speaker is gone on the next question", await speak.$(".speak"), null)
  const n = (await speak.spoken()).length
  await speak.keyboard.press("s")
  await wait(200)
  check("and s does nothing while answering", (await speak.spoken()).length, n)
  await speak.close()

  // A wrong answer is still an answer on screen, so it is speakable too — and
  // it speaks the corrected sentence, never the wrong thing the reader typed.
  const wrongSpeak = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly(), stub: speechStub() })
  await wrongSpeak.waitForSelector(".verb-sentence")
  await wait(450)
  const wrong = await asked(wrongSpeak)
  await answer(wrongSpeak, "nada")
  await wait(200)
  await wrongSpeak.tap(".speak")
  for (let i = 0; i < 40; i++) { if ((await wrongSpeak.spoken()).length >= 1) break; await wait(50) }
  check("a wrong answer speaks the correction, not the attempt", (await wrongSpeak.spoken()).at(-1)?.text, wrong.full)
  await wrongSpeak.close()

  // Error correction: the prompt shows the wrong form. The button must speak
  // the corrected sentence (the answer), never the prompt.
  const errSpeak = await open({ path: "/verbs", key: VERBS, seed: behind([...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...moodSlugs(), ...corpus.map(c => `paraphrase.${c.id}`)]), stub: speechStub() })
  await errSpeak.waitForSelector(".verb-sentence")
  await wait(450)
  const errPrompt = await errSpeak.text(".verb-sentence")
  // Find the matching bank row by the wrong prompt's shape (shares before/after).
  // Then answer with the correct form and read the corrected sentence back from
  // the page verdict, so the spoken-text expectation is derived from the page.
  const errRow = bank.find(s => errPrompt !== s.plain && errPrompt.startsWith(s.before) && errPrompt.endsWith(s.after))
  const errForm = table.get(`${errRow.infinitive}.${errRow.tense}.${errRow.person}`)
  await errSpeak.type(".verb-answer", errForm)
  await (await errSpeak.byText(".grade", "Check")).click()
  await wait(200)
  const verdictText = await errSpeak.text(".milestone")
  const corrected = verdictText?.replace(/^✓ /, "")
  check("a correction answer was accepted", typeof corrected === "string" && corrected.length > 0 && corrected !== errPrompt, true)
  await errSpeak.tap(".speak")
  for (let i = 0; i < 40; i++) { if ((await errSpeak.spoken()).length >= 1) break; await wait(50) }
  check("error correction speaks the corrected sentence", (await errSpeak.spoken()).at(-1)?.text, corrected)
  check("and not the wrong prompt", (await errSpeak.spoken()).at(-1)?.text === errPrompt, false)
  await errSpeak.close()

  // A paraphrase is self-graded: the answer is the model, revealed on tap, and
  // that is what gets spoken (the same comparison job as the cards).
  const paraSpeak = await open({ path: "/verbs", key: VERBS, seed: behind([...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs()]), stub: speechStub() })
  await paraSpeak.waitForSelector(".verb-prompt")
  await wait(450)
  check("no speaker before a paraphrase is revealed", await paraSpeak.$(".speak"), null)
  const paraPrompt = await paraSpeak.text(".verb-prompt")
  const paraRow = corpus.find(c => c.prompt === paraPrompt)
  await (await paraSpeak.byText(".grade", "Reveal")).click()
  await wait(200)
  check("speaker appears once the paraphrase is revealed", !!(await paraSpeak.$(".speak")), true)
  await paraSpeak.tap(".speak")
  for (let i = 0; i < 40; i++) { if ((await paraSpeak.spoken()).length >= 1) break; await wait(50) }
  check("a paraphrase speaks the model answer", (await paraSpeak.spoken()).at(-1)?.text, paraRow.model)
  // Still speakable while judging (the answer is still on screen).
  await paraSpeak.keyboard.press("s")
  for (let i = 0; i < 40; i++) { if ((await paraSpeak.spoken()).length >= 2) break; await wait(50) }
  check("and still speaks while judging", (await paraSpeak.spoken()).length, 2)
  await paraSpeak.close()

  // The drills' menu offers the same accent/voice choice as the cards, writing
  // the same keys so a choice on either page is the one the other reads.
  const voiceMenu = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly(), stub: speechStub() })
  await voiceMenu.waitForSelector(".verb-sentence")
  await wait(450)
  await voiceMenu.tap(".panel-toggle")
  check("accent row is present", !!(await voiceMenu.$(".panel-accent")), true)
  check("voice row is present", !!(await voiceMenu.$(".panel-voice")), true)
  await voiceMenu.tap(".panel-accent")
  await wait(150)
  check("cycling accent writes the shared key",
    await voiceMenu.evaluate(() => localStorage.getItem("flashcards.es.accent")), "es-ES")
  await voiceMenu.tap(".panel-voice")
  await wait(150)
  const chosenVoice = await voiceMenu.evaluate(() => localStorage.getItem("flashcards.es.voice"))
  check("cycling voice writes the shared key", typeof chosenVoice === "string" && chosenVoice.length > 0, true)
  await voiceMenu.close()

  // A device that already has its voices when the page loads (most, after the
  // first visit). They arrive before the page has read its saved choices, and
  // reading those must not throw them away: the menu rows must be there, and
  // the saved voice must be the one heard, as on the cards.
  const early = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly(), stub: speechStub(VOICES, { early: true }), local: { "flashcards.es.accent": "es-ES", "flashcards.es.voice": "Mónica" } })
  await early.waitForSelector(".verb-sentence")
  await wait(450)
  await early.tap(".panel-toggle")
  check("voices known at load: accent row is present", !!(await early.$(".panel-accent")), true)
  check("voices known at load: voice row is present", !!(await early.$(".panel-voice")), true)
  check("voices known at load: it shows the saved voice", await early.text(".panel-voice-name"), "Mónica")
  await asked(early)
  await early.dismiss()
  await answer(early, "nada")
  await wait(200)
  await early.tap(".speak")
  for (let i = 0; i < 40; i++) { if ((await early.spoken()).length >= 1) break; await wait(50) }
  const earlyHeard = (await early.spoken()).at(-1)
  check("voices known at load: speaks in the saved voice", earlyHeard?.voice, "Mónica")
  check("voices known at load: speaks in the saved accent", earlyHeard?.lang, "es-ES")
  await early.close()

  // The same device when its voices are the only ones for the accent: no
  // accent to choose, and the one voice named but not a control.
  for (const early of [true, false]) {
    const lone = await open({ path: "/verbs", key: VERBS, seed: shiftsOnly(), stub: speechStub([{ name: "Mónica", lang: "es-ES" }], { early }) })
    await lone.waitForSelector(".verb-sentence")
    await wait(450)
    await lone.tap(".panel-toggle")
    const when = early ? "known at load" : "delivered late"
    check(`one voice, ${when}: no accent row`, await lone.$(".panel-accent"), null)
    check(`one voice, ${when}: named, not a control`, await lone.text(".panel-voice.sole .panel-voice-name"), "Mónica")
    await lone.close()
  }

  // --- the progress sheet ---
  // One of each kind slipping, one that slipped and recovered, and history
  // for an item the bank no longer yields, which must count for nothing.
  const DAY = 86400000
  const shifts = shiftSlugs(), people = personSlugs()
  const entry = (slug, box, seen, missed, lapses, dueIn) =>
    ({ slug, box, seen, missed, lapses, direction: "recognition", due: Date.now() + dueIn * DAY })
  const worked = {
    version: formatVersion(), language: "verbs", deck: "none",
    cards: [
      entry(shifts[0], 5, 6, 0, 0, 30),
      entry(shifts[1], 5, 6, 0, 0, 30),
      entry(shifts[2], 5, 6, 0, 0, 30),
      entry(shifts[3], 1, 2, 1, 0, 0.5),
      entry(shifts[4], 1, 2, 1, 0, 0.5),
      entry(shifts[5], 0, 9, 5, 4, -0.1),
      entry(people[0], 1, 7, 3, 3, 0.2),
      entry(`paraphrase.${corpus[0].id}`, 0, 12, 8, 6, -0.1),
      entry(shifts[6], 4, 10, 4, 5, 10),
      entry("gone.preterite", 0, 100, 100, 9, -1),
    ],
  }
  const openSheet = async p => {
    await p.tap(".panel-toggle")
    ;(await p.byText(".panel-item", "See your progress")).click()
    await wait(250)
  }

  const sheet = await open({ path: "/verbs", key: VERBS, seed: worked })
  await sheet.waitForSelector(".verb-sentence")
  await wait(400)
  await openSheet(sheet)
  check("the menu opens a progress sheet", await sheet.text(".sheet-title"), "Progress")
  check("and closes behind it", await sheet.$(".panel"), null)

  // 38 right of 60, leaving out the hundred answers to an item that is gone.
  const tiles = await sheet.$$eval(".tile", es => es.map(e => e.textContent))
  check("accuracy over the items the bank still yields", tiles[0], "63%correct")
  check("mastered is a count", tiles[1], "3mastered")
  check("and it says what is coming tomorrow", tiles[2], "3due tomorrow")
  check("with the raw numbers behind the percentage", await sheet.text(".tiles-note"),
    "60 answers · 22 wrong · 2 due now")

  check("the sheet with something mastered does not say when the first will be", await sheet.$(".first-mastered"), null)

  // As the page would name each: a tense shift by verb and tense, a person
  // shift by the pronoun it asked for, a paraphrase by its English.
  const CODES = Object.fromEntries(Object.entries(PRONOUNS).map(([p, c]) => [c, p]))
  const [, pInf, pTense, pCode] = people[0].split(".")
  const listed = await sheet.$$eval(".leech", es => es.map(e =>
    [e.querySelector(".leech-label").textContent, e.querySelector(".leech-count").textContent]))
  check("what keeps slipping, worst first, each kind named as what it is", listed, [
    [corpus[0].prompt, "6"],
    [shifts[5].replace(".", " · "), "4"],
    [`${pInf} · ${pTense} · ${CODES[pCode]}`, "3"],
  ])

  // #29: the drills grow whenever a sentence is added, so a share of them
  // would fall every time the app got better. A fraction reads as *200 of
  // 1000*, numbers either side; a bare "of" would also match a paraphrase's
  // prompt, which is rendered here as its label.
  const body = await sheet.text(".sheet-body")
  check("no fraction of a total anywhere on it",
    [/\d+\s+of\s+\d+/.test(body), await sheet.$(".deck-progress"), await sheet.$(".bands")], [false, null, null])

  // --- the grid (#32) ---
  // Every square's state worked out again here, from the CSVs and the seed
  // rather than from the app: which items the two shifts yield onto a
  // square, how far the seed has them, and what the coverage says of the
  // squares nothing asks. Error correction moves no square, and reaches
  // none the shifts do not, so it is not here.
  const coverage = rows("data/es-verb-coverage.csv")
  const verbs = [...new Set(coverage.map(r => r[0]))]
  const TENSES = ["present", "preterite", "imperfect", "subjunctive"]
  const seeded = new Map(worked.cards.map(c => [c.slug, c]))
  const onSquare = (inf, tense) => [...shiftSlugs(), ...personSlugs()].filter(slug =>
    slug === `${inf}.${tense}` || slug.startsWith(`person.${inf}.${tense}.`))
  const expectedState = (inf, tense) => {
    const items = onSquare(inf, tense)
    // A trigger frame asks the subjunctive cells of its nine verbs (#230), but
    // its pool spans a verb's present and subjunctive and so is wholly on no
    // square: the square is asked, and shows no progress. See #238.
    if (items.length === 0 && tense === "subjunctive" && moodVerbs().includes(inf)) return "not started"
    if (items.length === 0) {
      const verdicts = coverage.filter(r => r[0] === inf && r[2] === tense).map(r => r[7])
      return verdicts.every(v => v === "skip") ? "left out on purpose" : "nothing asks this yet"
    }
    const boxes = items.map(slug => seeded.get(slug)?.box)
    if (boxes.every(b => b >= 5)) return "known"
    if (boxes.every(b => b === undefined)) return "not started"
    // The mean box, an item not yet met counting as 0 (#146).
    const total = boxes.reduce((sum, b) => sum + (b ?? 0), 0)
    if (total >= 4 * boxes.length) return "nearly known"
    if (total >= 2 * boxes.length) return "climbing"
    return "just started"
  }
  const squares = await sheet.$$eval(".grid-square", es => es.map(e => e.title))
  check("a square for every verb and tense", squares.length, verbs.length * TENSES.length)
  check("verbs in the deck's order, not the table's",
    await sheet.$$eval(".grid-verb", es => es.map(e => e.textContent)),
    [...verbs].sort((a, b) => (deckRank.get(a) ?? Infinity) - (deckRank.get(b) ?? Infinity)))
  const expected = verbs.flatMap(inf => TENSES.map(t => `${inf} · ${t} — ${expectedState(inf, t)}`)).sort()
  check("every square in the state the data and the seed give it", [...squares].sort(), expected)
  const tally = state => expected.filter(e => e.endsWith(state)).length
  // The seed has no square in the middle of the ladder, which the unit spec
  // covers, along with the boundaries.
  check("and the states it can show are on it",
    ["known", "nearly known", "just started", "not started", "nothing asks this yet", "left out on purpose"]
    .map(s => tally(s) > 0), [true, true, true, true, true, true])
  check("with a legend naming them, and counting none",
    await sheet.$$eval(".grid-legend .legend-item", es => es.map(e => e.textContent)),
    ["known", "nearly known", "climbing", "just started", "not started", "nothing asks this yet", "left out on purpose"])
  check("each shade of the ladder is a different colour",
    new Set(await sheet.$$eval(".grid-legend .swatch", es => es.slice(0, 5).map(e => getComputedStyle(e).backgroundColor))).size, 5)

  // A reference, not only a score: a square opens onto its forms.
  const squareFor = (inf, tense) => `.grid-square[title^="${inf} · ${tense} —"]`
  await sheet.tap(squareFor("tener", "preterite"))
  await wait(100)
  check("a tapped square shows its forms",
    await sheet.$$eval(".grid-form", es => es.map(e => e.textContent)),
    Object.entries(PRONOUNS).map(([pronoun, code]) => `${pronoun} ${table.get(`tener.preterite.${code}`)}`))
  check("under its own row", await sheet.text(".grid-detail-head"), "tener · preterite")
  await sheet.tap(squareFor("ser", "subjunctive"))
  await wait(100)
  check("tapping another moves it there", await sheet.$$eval(".grid-detail", es => es.length), 1)
  await sheet.tap(squareFor("ser", "subjunctive"))
  await wait(100)
  check("and tapping it again closes it", await sheet.$(".grid-detail"), null)

  // A left-out square opens too, and says why rather than leaving it blank.
  const leftOut = expected.find(e => e.endsWith("left out on purpose")).split(" — ")[0].split(" · ")
  await sheet.tap(squareFor(...leftOut))
  await wait(100)
  check("a left-out square says why", await sheet.text(".grid-detail-state"),
    "Left out on purpose: the regular endings give every form.")

  const overflow = await sheet.evaluate(() => {
    const grid = document.querySelector(".grid")
    return [document.documentElement.scrollWidth > window.innerWidth, grid.scrollWidth > grid.clientWidth]
  })
  check("fits a phone without scrolling sideways", overflow, [false, false])

  await sheet.tap(".sheet-close")
  check("and it closes", await sheet.$(".sheet"), null)
  check("no page errors", sheet.errors, [])
  await sheet.close()

  // While nothing is mastered the sheet says why that is, and when it ends.
  const waiting = await open({ path: "/verbs", key: VERBS, seed: {
    version: formatVersion(), language: "verbs", deck: "none",
    cards: [...shiftSlugs(), ...personSlugs(), ...porParaSlugs(), ...errorSlugs, ...moodSlugs(),
            ...corpus.map(r => `paraphrase.${r.id}`)].map(slug =>
      ({ slug, box: 4, seen: 8, missed: 0, lapses: 0, direction: "recognition", due: Date.now() + 5 * 86400000 })),
  } })
  await waiting.waitForSelector(".done-title")
  await wait(300)
  await openSheet(waiting)
  check("a flat sheet says when the first item could be mastered",
    await waiting.text(".first-mastered"), "The first can be mastered in 5 days, answering each when it is due.")
  check("and every square is nearly known, not the same shade as a beginner's",
    await waiting.$$eval(".grid-square.nearly", es => es.length) > 0, true)
  check("no page errors", waiting.errors, [])
  await waiting.close()

  // Nothing answered is nothing to divide, not 0% or 100%.
  const fresh = await open({ path: "/verbs", key: VERBS })
  await fresh.waitForSelector(".verb-sentence")
  await wait(400)
  await openSheet(fresh)
  check("an untouched page claims no accuracy",
    (await fresh.$$eval(".tile", es => es.map(e => e.textContent)))[0], "—correct")
  check("says so", await fresh.text(".tiles-note"), "No answers yet.")
  check("and lists nothing as slipping", await fresh.$(".leeches"), null)
  check("no page errors", fresh.errors, [])
  await fresh.close()

  // Typing is a render per key, and a render once built a whole session for a
  // button on a screen that was not showing (#190: ~90 ms a key, a third of a
  // second on a phone). Time is too noisy to assert on a runner, so count
  // instead: a session is built out of `filter`, and the render of an open
  // question needs none. Unfixed, six keys made tens of thousands of calls.
  const typing = await open({ path: "/verbs", key: VERBS })
  await typing.waitForSelector(".verb-answer")
  await typing.evaluate(() => {
    window.__filters = 0
    const filter = Array.prototype.filter
    Array.prototype.filter = function (...args) { window.__filters++; return filter.apply(this, args) }
  })
  await typing.type(".verb-answer", "abcdef")
  await wait(100)
  check("typing in the box builds no session", await typing.evaluate(() => window.__filters) < 500, true)
  check("and the keys still land", await typing.$eval(".verb-answer", e => e.value), "abcdef")
  check("no page errors", typing.errors, [])
  await typing.close()
}
