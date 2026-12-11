import { useCallback, useEffect, useRef, useState } from 'react'
import { MOBILE_DICTATION_HIDDEN_QUERY, dictationErrorMessage, micBlockedByPolicy, readRecognition, recognitionCtor, type RecognitionLike } from '../lib/voice'
import { useMediaQuery } from './useMediaQuery'

/* Dictation for a chat box (obj 901870). The browser's speech recognition
   hears the person; each finished phrase is handed to `onText` (the composer
   puts it in the box, where it can be edited before Send). Words still being
   heard are in `interim`, for a quiet "Listening…" line. Nothing is ever sent
   from here.

   Hidden on mobile / foldable viewports and coarse-pointer touch devices
   (obj 902702): iOS WebView / mobile Safari speech recognition shows a dead
   recording state without transcribing, while OS dictation / Whisper Flow
   handles voice input cleanly. Desktop behavior is unchanged. */

export interface Dictation {
  /** This browser can dictate. False = hide the mic. */
  supported: boolean
  listening: boolean
  /** Words heard but not final yet. */
  interim: string
  /** Why dictation stopped, when the person needs to know. */
  error: string | null
  start: () => void
  stop: () => void
  toggle: () => void
}

export function useDictation(onText: (words: string) => void, opts: { lang?: string } = {}): Dictation {
  const Ctor = recognitionCtor()
  const mobileHidden = useMediaQuery(MOBILE_DICTATION_HIDDEN_QUERY)
  const supported = !!Ctor && !mobileHidden
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState('')
  const [error, setError] = useState<string | null>(null)
  const rec = useRef<RecognitionLike | null>(null)
  const emit = useRef(onText)
  emit.current = onText

  const stop = useCallback(() => {
    rec.current?.stop()
  }, [])

  const start = useCallback(() => {
    if (!supported || !Ctor || rec.current) return
    setError(null)
    setInterim('')
    let r: RecognitionLike
    try {
      r = new Ctor()
    } catch {
      setError(dictationErrorMessage('unknown'))
      return
    }
    r.lang = opts.lang || (typeof navigator !== 'undefined' && navigator.language) || 'en-US'
    r.continuous = true
    r.interimResults = true
    r.onresult = e => {
      const { final, interim: heard } = readRecognition(e)
      if (final) emit.current(final)
      setInterim(heard)
    }
    r.onerror = e => {
      const msg = dictationErrorMessage(e?.error ?? '', { policyBlocked: micBlockedByPolicy() })
      if (msg) setError(msg)
    }
    r.onend = () => {
      if (rec.current === r) rec.current = null
      setListening(false)
      setInterim('')
    }
    rec.current = r
    try {
      r.start()
      setListening(true)
    } catch {
      rec.current = null
      setError(dictationErrorMessage('unknown'))
    }
  }, [supported, Ctor, opts.lang])

  const toggle = useCallback(() => {
    if (rec.current) stop()
    else start()
  }, [start, stop])

  // Resizing into a mobile width while listening stops recognition cleanly.
  useEffect(() => {
    if (mobileHidden && rec.current) rec.current.stop()
  }, [mobileHidden])

  // Leaving the page (or the chat) never leaves the microphone on.
  useEffect(() => () => {
    const r = rec.current
    rec.current = null
    if (r) {
      r.onresult = null
      r.onend = null
      r.onerror = null
      r.abort()
    }
  }, [])

  return { supported, listening, interim, error, start, stop, toggle }
}
