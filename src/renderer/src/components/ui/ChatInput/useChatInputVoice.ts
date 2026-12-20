import { useState, useRef, useEffect, useCallback } from 'react'
import { useSettingsStore } from '../../../store/settings.store'
import { useVoiceInput } from '../../../hooks/useVoiceInput'

interface UseChatInputVoiceOptions {
  value: string
  onChangeValue: (text: string) => void
  textareaRef: React.RefObject<HTMLDivElement>
}

/**
 * Голосовой ввод (STT) в инпут-баре + анимированная «печать» распознанного
 * текста по словам. Вынесено из ChatInput.tsx, чтобы не раздувать god-компонент.
 *
 * Провайдер и размер модели читаются из персистентных настроек (electron-store).
 * 'local' — локальный Whisper (оффлайн), 'groq' — Groq API fallback.
 * 'webspeech' обрабатывается отдельно (live, прямо в textarea) — пока не MVP.
 */
export function useChatInputVoice({ value, onChangeValue, textareaRef }: UseChatInputVoiceOptions) {
  const sttProvider = useSettingsStore(s => (s.settings['sttProvider'] as 'local' | 'groq') ?? 'local')
  const sttModelSize = useSettingsStore(s => (s.settings['sttModelSize'] as 'tiny' | 'base') ?? 'tiny')

  // Value до начала записи — для восстановления при cancel/error.
  const preVoiceValueRef = useRef('')

  const voice = useVoiceInput({
    provider: sttProvider,
    modelSize: sttModelSize,
  })

  // При начале записи — сохраняем текущий value как базу.
  useEffect(() => {
    if (voice.state === 'requesting') {
      preVoiceValueRef.current = value
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.state])

  // Анимированная «печать» распознанного текста по словам. Таймер хранится в
  // ref чтобы survive re-render'ы; ref на callback для доступа к свежему value.
  const voiceTypingRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const voiceWordsQueueRef = useRef<string[]>([])
  const [isVoiceTyping, setIsVoiceTyping] = useState(false)
  const latestValue = value

  // Стоп анимации печати (и финальный flush текста).
  const stopVoiceTyping = useCallback(() => {
    if (voiceTypingRef.current) {
      clearInterval(voiceTypingRef.current)
      voiceTypingRef.current = null
    }
    voiceWordsQueueRef.current = []
    setIsVoiceTyping(false)
  }, [])

  // Запуск анимированной печати: дробим text на слова, печатаем по ~55ms/слово.
  const startVoiceTyping = useCallback((text: string) => {
    stopVoiceTyping()
    const words = text.split(/\s+/).filter(Boolean)
    if (words.length === 0) return
    voiceWordsQueueRef.current = words
    setIsVoiceTyping(true)
    // value is captured from the current render; interval owns the local buffer.
    const currentValue = latestValue
    const sep = currentValue && !currentValue.endsWith(' ') && !currentValue.endsWith('\n') ? ' ' : ''
    let acc = currentValue + sep
    voiceTypingRef.current = setInterval(() => {
      const w = voiceWordsQueueRef.current.shift()
      if (!w) { stopVoiceTyping(); return }
      acc = (acc && !acc.endsWith(' ') ? acc + ' ' : acc) + w
      onChangeValue(acc)
      // Прокрутка в конец после каждого слова.
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (el) { el.scrollTop = el.scrollHeight }
      })
    }, 55)
  }, [stopVoiceTyping, onChangeValue, textareaRef, latestValue])

  // Cleanup при unmount.
  useEffect(() => {
    return () => stopVoiceTyping()
  }, [stopVoiceTyping])

  // ── Клик по кнопке mic: toggle запись ──
  // idle/error → start(); recording → stop() → восстановить базу + анимация
  //   печати финального текста по словам.
  const handleMicClick = useCallback(() => {
    if (voice.state === 'error') {
      stopVoiceTyping()
      onChangeValue(preVoiceValueRef.current)
      void voice.start()
    } else if (voice.state === 'idle') {
      void voice.start()
    } else if (voice.state === 'recording') {
      void voice.stop().then(text => {
        if (!text) {
          stopVoiceTyping()
          onChangeValue(preVoiceValueRef.current)
          return
        }
        // Восстанавливаем базу (pre-voice value) и анимированно печатаем финал.
        onChangeValue(preVoiceValueRef.current)
        startVoiceTyping(text)
      })
    }
    // transcribing — игнорируем (идёт распознавание, дождитесь)
  }, [voice, startVoiceTyping, stopVoiceTyping, onChangeValue])

  return { voice, isVoiceTyping, handleMicClick }
}
