import { useEffect } from 'react'
import { useChatStore } from '../store/chat.store'
import type { Message } from '../../../shared/types'

// ── useBackgroundLoadFullChat — тихая фоновая догрузка всей истории ────────
// После первой загрузки окна (50 сообщений) тихо догружаем старые страницы
// в фоне, пока не выгрузим весь чат. Без индикатора, без прыжков скролла —
// компенсация позиции идёт через prependingRef (тот же ref, что у скролл-
// триггера loadOlderMessages: useLayoutEffect в ChatPage/SplitChatPane
// отрабатывает для обеих дорожек).
//
// Прерывается: смена чата, большой чат (> LARGE_CHAT_THRESHOLD — оставляем
// reverse-infinite scroll со спиннером), или уже всё загружено.
//
// Дедуп со скролл-триггером: общий busy-сигнал (isBusy/setBusy). Пока фон
// держит busy=true (на время IPC), скролл-триггер loadOlderMessages отрабаты-
// вает вхолостую (ранний return по busy). На idle-yield слот свободен, но
// single-threaded JS гарантирует: только один из них держит busy за раз.
//
// isBusy/setBusy абстрактны: ChatPage передаёт стор-флаг isLoadingOlder
// (через getState/setState — всегда свежий), SplitChatPane — локальный ref
// (независимость от ChatPage в split-режиме, без кросс-контаминации).

export interface BackgroundLoadOptions {
  /** id чата, для которого идёт догрузка (currentChatId чата или splitChatId). */
  chatId: string | null
  /** true для больших чатов (> LARGE_CHAT_THRESHOLD) — фон не запускается. */
  isLargeChat: boolean
  /** ref на prepending-снапшот скролла (общий со скролл-триггером). */
  prependingRef: React.MutableRefObject<{ oldScrollHeight: number; oldScrollTop: number; chatId?: string } | null>
  /** ref на скролл-контейнер (.chat-messages) — для замера scrollHeight. */
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  /** Размер страницы догрузки. */
  pageSize?: number
  /** Свежий read-флаг «идёт загрузка» (без stale-closure: getState или ref). */
  isBusy: () => boolean
  /** Установить флаг «идёт загрузка» для локального fallback-режима. */
  setBusy: (v: boolean) => void
  /** Атомарно занять слот загрузки. Возвращает владельца запроса. */
  beginBusy?: (chatId: string, session: number | null) => symbol | null
  /** Освободить слот только владельцу, который его занял. */
  finishBusy?: (owner: symbol) => void
  /** История первого окна уже показана; фон не конкурирует с cache-miss IPC. */
  isHistoryReady?: () => boolean
  /** true — пользователь только что печатал. Догрузку откладываем: паузы между
   * нажатиями выглядят как idle, и страница истории грузилась ровно во время
   * набора (prepend → новый массив messages → полный пересчёт измерений
   * виртуализатора поверх ввода). */
  isUserTyping?: () => boolean
}

const DEFAULT_PAGE_SIZE = 50
// SplitChatPane uses the legacy setBusy callback without an owner token. Keep
// the lease outside the effect so an old A request cannot clear B's busy flag.
const fallbackBusyOwners = new WeakMap<(value: boolean) => void, symbol>()

export function useBackgroundLoadFullChat({
  chatId,
  isLargeChat,
  prependingRef,
  scrollContainerRef,
  pageSize = DEFAULT_PAGE_SIZE,
  isBusy,
  setBusy,
  beginBusy,
  finishBusy,
  isHistoryReady,
  isUserTyping,
}: BackgroundLoadOptions) {
  useEffect(() => {
    if (!chatId) return
    if (isLargeChat) return // большой чат — reverse-infinite scroll со спиннером

    let cancelled = false
    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
    // requestIdleCallback не блокирует rAF-цикл автоскролла/отрисовки.
    const idleYield = () =>
      new Promise<void>(r => {
        const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback
        if (ric) ric(() => r())
        else setTimeout(r, 50)
      })

    // Не стартуем в кадр переключения: первая же страница истории = IPC +
    // prependOlderMessages → новый массив messages → полный пересчёт измерений
    // виртуализатора, ровно поверх первого рендера нового чата. Два idle-слота
    // = лента успевает отрисоваться и вуаль переключения уйти.
    const run = async () => {
      await idleYield()
      await idleYield()
      while (!cancelled && isHistoryReady && !isHistoryReady()) {
        await sleep(60)
      }
      if (cancelled) return
      while (!cancelled) {
        const st = useChatStore.getState()
        // Свитч чата — стоп.
        if (st.currentChatId !== chatId && st.splitChatId !== chatId) return
        // Скролл-триггер (или предыдущая итерация) ещё грузит — ждём.
        if (isBusy()) { await sleep(60); continue }
        // Пользователь печатает — догрузка подождёт. Паузы между нажатиями
        // проходят как idle, и без этого проверка «попадала» ровно в момент
        // набора: prepend → новый массив messages → пересчёт измерений
        // виртуализатора прямо поверх ввода.
        if (isUserTyping?.()) { await sleep(250); continue }
        // Окно целевого чата. Для current — messages + hasOlderMessages;
        // для split — messagesByChat[chatId] (entry). Кеш актуален для обоих.
        const entry = st.messagesByChat[chatId]
        const hasOlder = entry?.hasOlder ?? (st.currentChatId === chatId ? st.hasOlderMessages : false)
        if (!hasOlder) return // всё загружено
        const windowMessages: Message[] = entry?.messages ?? (st.currentChatId === chatId ? st.messages : [])
        const oldest = windowMessages[0]
        if (!oldest) return
        const session = st.currentChatId === chatId ? st.historySession : null
        const revision = st.currentChatId === chatId ? st.historyRevision : null
        const cursorId = oldest.id

        // В ChatPage слот занимает store-операция с владельцем. В split-панели
        // остаётся локальный ref, потому что её busy независим от основного чата.
        const owner = beginBusy
          ? beginBusy(chatId, session)
          : (() => {
              if (isBusy()) return null
              const next = Symbol(chatId)
              fallbackBusyOwners.set(setBusy, next)
              setBusy(true)
              return next
            })()
        if (!owner) {
          await sleep(60)
          continue
        }
        try {
          const res = await window.syntee.chat.getMessagesPage(chatId, pageSize, oldest.createdAt, oldest.id) as { messages: Message[]; hasMore: boolean }
          // Пока грузили — свитч/удаление. Слот освободит finally.
          if (cancelled) return
          const after = useChatStore.getState()
          if ((after.currentChatId !== chatId && after.splitChatId !== chatId)
            || (session !== null && after.historySession !== session)
            || (revision !== null && after.historyRevision !== revision)) return
          const existing = after.messagesByChat[chatId]?.messages
            ?? (after.currentChatId === chatId ? after.messages : [])
          if (existing[0]?.id !== cursorId) return
          const existingIds = new Set(existing.map(message => message.id))
          const hasNewOlderMessages = res.messages.some(message => !existingIds.has(message.id))
          // Снимаем геометрию только если действительно будет prepend и
          // непосредственно перед ним: рост DOM во время IPC не попадает в delta.
          const el = scrollContainerRef.current
          if (el && hasNewOlderMessages) {
            prependingRef.current = { oldScrollHeight: el.scrollHeight, oldScrollTop: el.scrollTop, chatId }
          }
          // prependOlderMessages обновит кеш и остановит курсор при ответе
          // без прогресса.
          useChatStore.getState().prependOlderMessages(chatId, res.messages, res.hasMore)
        } catch (error: unknown) {
          // Ошибка IPC — освобождаем слот и оставляем ручную повторную попытку.
          console.warn(`[chat-history] background load failed for ${chatId}`, error)
          return
        } finally {
          if (finishBusy) {
            finishBusy(owner)
          } else if (fallbackBusyOwners.get(setBusy) === owner) {
            fallbackBusyOwners.delete(setBusy)
            setBusy(false)
          }
        }

        // Отдаём кадр браузеру: автоскролл/отрисовка/компенсация успевают.
        await idleYield()
      }
    }

    run()
    return () => { cancelled = true }
    // chatId/isLargeChat/prependingRef/scrollContainerRef стабильны по refs;
    // isBusy/setBusy — стабильные (useCallback/getState). mount-once на
    // смену chatId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, isLargeChat])
}
