import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { MainPage } from '../../../store/nav.store'

const PAGE_TRANSITION_MS = 220
const pageMotionStyles = `
.page-motion-host {
  isolation: isolate;
  box-shadow:
    inset 0 1px 0 color-mix(in srgb, var(--workspace-rim, var(--border)) 58%, transparent),
    0 18px 44px -36px rgba(var(--shadow-rgb), 0.72);
  animation: page-host-in ${PAGE_TRANSITION_MS}ms var(--workspace-ease, cubic-bezier(0.22, 1, 0.36, 1)) both;
}
.page-motion-host > * { min-width: 0; min-height: 0; }
@keyframes page-host-in { from { opacity: .78; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .page-motion-host { animation: none; } }
`

/** The browser transitions rendered pixels; never clone or retain a React page.
 * Real descendants keep their own layout/animations. On navigation the outgoing
 * page and all its portals unmount normally, independent of nested motion exits.
 */
export default function PageTransitionHost({ page, chat, children }: {
  page: MainPage; chat: ReactNode; children: ReactNode
}) {
  const chatRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = chatRef.current
    if (!host) return
    if (page !== 'chat' && host.contains(document.activeElement)) {
      (document.activeElement as HTMLElement | null)?.blur()
    }
    host.inert = page !== 'chat'
    return () => { host.inert = false }
  }, [page])

  return (
    <>
      <style>{pageMotionStyles}</style>
      <div ref={chatRef} className={`page-host ${page === 'chat' ? '' : 'page-host--hidden'}`}
        aria-hidden={page !== 'chat' || undefined}>
        {chat}
      </div>
      {page !== 'chat' && (
        <div key={page} className="page-motion-host">
          {children}
        </div>
      )}
    </>
  )
}
