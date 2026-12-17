import { VOICES, speechStub, wait } from "./harness.mjs"

export const name = "Pronunciation, accent and voice"

// Speaking goes through a fork and a voice-list check, so it lands a little
// after the click. Wait for the utterance rather than guessing at a delay.
const spokenAtLeast = async (page, n) => {
  for (let i = 0; i < 40; i++) {
    if ((await page.spoken()).length >= n) return
    await wait(50)
  }
}

export default async ({ check, open }) => {
  const page = await open({ stub: speechStub() })
  await page.waitForSelector(".prompt")
  await wait(450)

  check("no speaker before the flip — it would give the answer away", await page.$(".speak"), null)
  await page.tap(".card")
  check("the speaker appears with the answer", !!(await page.$(".speak")), true)

  await page.tap(".speak")
  await spokenAtLeast(page, 1)
  const said = (await page.spoken()).at(-1)
  check("it says the Spanish, not the English", said.text, "yo")
  check("in the default accent", said.lang, "es-MX")
  check("choosing the real voice over the novelty ones", said.voice, "Paulina")
  check("a shade slower than natural", said.rate, 0.9)
  check("and does not cancel when nothing is speaking",
    await page.evaluate(() => window.__cancels), 0)

  await page.keyboard.press("s")
  await spokenAtLeast(page, 2)
  check("the s key speaks too", (await page.spoken()).length, 2)
  check("interrupting an utterance in flight", await page.evaluate(() => window.__cancels), 1)

  await page.tap(".panel-toggle")
  check("one accent row, not one per voice, on Mexican by default",
    await page.$$eval(".panel-accent-name", es => es.map(e => e.textContent)), ["Mexico"])
  check("the voice row shows the automatic pick", await page.text(".panel-voice-name"), "Paulina")

  await page.tap(".panel-voice")
  check("cycling moves off a pick that may not work, and the quality voice reads differently",
    await page.text(".panel-voice-name"), "Paulina (Enhanced)")
  await page.tap(".panel-voice")
  check("then on to the next voice", await page.text(".panel-voice-name"), "Rocko")
  await spokenAtLeast(page, 3)
  check("previewing it with the word that shows the difference",
    (await page.spoken()).at(-1), { text: "gracias", lang: "es-MX", rate: 0.9, voice: "Rocko (Spanish (Mexico))" })
  await page.tap(".panel-voice")
  check("and keeps going", await page.text(".panel-voice-name"), "Eddy")
  await page.tap(".panel-voice")
  check("wrapping around", await page.text(".panel-voice-name"), "Paulina")

  await page.tap(".panel-accent")
  await wait(150)
  check("cycling the accent wraps to Spain", await page.text(".panel-accent-name"), "Spain")
  check("switching accent repicks that accent's voice", await page.text(".panel-voice-name"), "Mónica")
  check("and persists the choice",
    await page.evaluate(() => localStorage.getItem("flashcards.es.accent")), "es-ES")
  check("the accent stays out of the progress blob",
    Object.keys(await page.stored() ?? {}).sort(), [])

  await page.dismiss()
  await page.tap(".card")
  await page.tap(".speak")
  await spokenAtLeast(page, 5)
  check("cards speak in the chosen voice", (await page.spoken()).at(-1).voice, "Mónica")
  // This suite had no error assertion, so a thrown exception was invisible.
  check("no page errors", page.errors, [])
  await page.close()

  // A device that already knows its voices when the page loads: they arrive
  // before the saved choices are read, and must survive that.
  const early = await open({ stub: speechStub(VOICES, { early: true }), local: { "flashcards.es.accent": "es-ES", "flashcards.es.voice": "Mónica" } })
  await early.waitForSelector(".prompt")
  await wait(450)
  await early.tap(".card")
  await early.tap(".speak")
  await spokenAtLeast(early, 1)
  const earlySaid = (await early.spoken()).at(-1)
  check("voices known at load: cards speak in the saved voice", earlySaid.voice, "Mónica")
  check("voices known at load: and the saved accent", earlySaid.lang, "es-ES")
  await early.tap(".panel-toggle")
  check("voices known at load: both rows are present", [!!(await early.$(".panel-accent")), !!(await early.$(".panel-voice"))], [true, true])
  await early.close()

  // A device that speaks only one Spanish has nothing to choose between.
  const solo = await open({ stub: speechStub([{ name: "Mónica", lang: "es-ES" }]) })
  await solo.waitForSelector(".prompt")
  await wait(450)
  await solo.tap(".panel-toggle")
  check("no accent row when there is one locale", (await solo.$$(".panel-accent")).length, 0)
  // Not a control with one voice, but still named - a listed voice can be a
  // dud, and its name is where working that out starts.
  check("the lone voice is still named", await solo.text(".panel-voice-name"), "Mónica")
  check("but is not a button", await solo.$eval(".panel-voice", e => e.tagName), "DIV")
  check("but the panel still works", !!(await solo.$(".panel-item")), true)
  await solo.close()

  // The invariant that matters: never hand the engine no voice at all, or it
  // falls back to an English one reading Spanish.
  const shifting = await open({
    stub: speechStub(VOICES) + `
      setTimeout(() => {
        const only = [{ name: "Mónica", lang: "es-ES" }]
        Object.defineProperty(window.speechSynthesis, "getVoices", { value: () => only })
      }, 600)
    `,
  })
  await shifting.waitForSelector(".prompt")
  await wait(900)
  await shifting.tap(".card")
  await shifting.tap(".speak")
  await spokenAtLeast(shifting, 1)
  check("a voice that vanished falls back to another Spanish one",
    (await shifting.spoken()).at(-1).voice, "Mónica")
  check("and no page errors along the way", shifting.errors, [])
  await shifting.close()
}
