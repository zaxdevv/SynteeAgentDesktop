import { memo, useEffect, useState } from 'react'
import { useChatStore } from '../../../store/chat.store'
import { isSideChat, sideParent } from '../../../hooks/chatRunRuntime'
import AppIcon from '../AppIcon/AppIcon'

const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

/** Subscribes only to speed, so a new sample doesn't re-render the Markdown or the chat list. */
export default memo(function LiveStreamSpeed({ chatId }: { chatId: string }) {
  const sample = useChatStore(state => isSideChat(chatId)
    ? state.sideChatByChat[sideParent(chatId)]?.live?.outputSpeed
    : state.liveByChat[chatId]?.outputSpeed)
  const [expired, setExpired] = useState<number>()
  useEffect(() => {
    if (!sample) return
    const timeout = setTimeout(() => setExpired(sample.at), Math.max(0, sample.at + 2000 - performance.now()))
    return () => clearTimeout(timeout)
  }, [sample])
  if (!sample || expired === sample.at || performance.now() - sample.at >= 2000) return null
  return (
    <span className="message-stream-speed" title="Оценка скорости по полученному тексту и рассуждениям за последние секунды">
      <AppIcon name="gauge" size="xs" />
      ≈ {format.format(sample.rate)} ток/с
    </span>
  )
})
