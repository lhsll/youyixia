import { Script } from 'scripting'
import { MailLanguageSpeech } from './mail-language-speech'
import type { MailSpeechPort } from './mail-language-speech'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); assertions++ }
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
function fixture() {
  let speaking = false, speaks = 0, stops = 0
  const events = new Map<string, Set<() => void>>()
  const states: boolean[] = []
  const port: MailSpeechPort = {
    speak: async () => { speaks++; speaking = true }, // Enqueue acknowledgement only.
    stop: async () => { stops++; speaking = false },
    isSpeaking: async () => speaking,
    addListener: (event, listener) => { if (!events.has(event)) events.set(event, new Set()); events.get(event)!.add(listener) },
    removeListener: (event, listener) => { events.get(event)?.delete(listener) },
  }
  const controller = new MailLanguageSpeech(port, active => states.push(active))
  return { controller, port, states, speaks: () => speaks, stops: () => stops, setSpeaking: (value: boolean) => { speaking = value }, emit: (event: string) => { for (const listener of [...events.get(event) || []]) listener() }, listeners: () => [...events.values()].reduce((sum, set) => sum + set.size, 0) }
}
const options = { isMarkdown: false as const, isSSML: false as const, voiceLanguage: 'en' }
async function main() {
  let f = fixture()
  check(await f.controller.start('Synthetic utterance only.', options, () => true), 'first speech enqueues')
  check(f.controller.active && f.states[f.states.length - 1] === true, 'enqueue Promise resolving does not clear speaking state')
  check(!await f.controller.start('Duplicate', options, () => true) && f.speaks() === 1, 'active utterance cannot be queued twice')
  f.setSpeaking(false); f.emit('finish'); await flush()
  check(!f.controller.active && f.listeners() === 0, 'native finish plus no active speech releases ownership and listeners')
  f = fixture(); await f.controller.start('Synthetic private fixture.', options, () => true)
  await f.controller.stop()
  check(f.stops() === 1 && !f.controller.active && f.listeners() === 0, 'explicit stop still reaches native port after early enqueue resolve')
  f = fixture(); await f.controller.start('Synthetic private fixture.', options, () => true)
  f.controller.dispose(); await flush()
  check(f.stops() === 1 && f.listeners() === 0, 'dismissing the page stops actual queued speech and removes listeners')
  check(!await f.controller.start('After close', options, () => true), 'disposed controller cannot restart')
  f = fixture(); await f.controller.start('First', options, () => true); await f.controller.stop()
  await f.controller.start('Second', options, () => true)
  f.emit('cancel'); await flush()
  check(f.controller.active, 'late old cancel does not release new active native playback')
  f.setSpeaking(false); f.emit('finish'); await flush()
  check(!f.controller.active, 'new playback can complete normally after late event')
  f = fixture(); f.setSpeaking(true)
  let error = ''
  try { await f.controller.start('Do not append', options, () => true) } catch (value) { error = String(value) }
  check(error.includes('系统已有朗读任务') && f.speaks() === 0 && f.stops() === 0, 'existing unrelated speech is neither appended to nor stopped')
  f = fixture(); check(!await f.controller.start('Stale', options, () => false) && f.speaks() === 0, 'invalid page cannot start audio')
  f = fixture(); const queued = deferred<void>(); f.port.speak = async () => { f.setSpeaking(true); await queued.promise }
  const starting = f.controller.start('Pending enqueue', options, () => true)
  await flush(); check(f.controller.active, 'ownership begins before native enqueue promise settles')
  await f.controller.stop(); check(f.stops() === 1, 'stop during enqueue sent once')
  check(!await f.controller.start('Must wait', options, () => true), 'new start blocked until old enqueue settles')
  f.setSpeaking(true); queued.resolve(); check(!await starting, 'late enqueue acknowledgement is stale')
  check(f.stops() === 2, 'late enqueue gets a second stop before any next utterance can start')
  f = fixture(); f.port.speak = async () => { throw new Error('PRIVATE_NATIVE_ERROR') }
  try { await f.controller.start('Fail', options, () => true) } catch (value) { error = String(value) }
  check(!error.includes('PRIVATE_NATIVE_ERROR') && !f.controller.active && f.listeners() === 0, 'enqueue failure is fixed safe error and cleans up')
  f = fixture(); let current = true
  const available = deferred<boolean>(); f.port.isSpeaking = () => available.promise
  const beforeQueue = f.controller.start('Current check', options, () => current); await flush(); current = false; available.resolve(false)
  check(!await beforeQueue && f.speaks() === 0, 'page rechecked after native playback-state await')
  console.log(JSON.stringify({ suite: 'mail-language-speech-memory', passed: assertions, realSpeech: 0, realNetwork: 0, note: 'Injected enqueue-acknowledgement, isSpeaking and event ports; no native audio session or TTS calls.' }))
}
main().catch(error => { console.error(error); throw error }).finally(() => Script.exit())
