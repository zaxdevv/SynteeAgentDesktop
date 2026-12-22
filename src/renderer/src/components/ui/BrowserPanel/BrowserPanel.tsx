// ── BrowserPanel: встроенный браузер в правой панели ──────────────────────
//
// <webview> в DOM — React-UI (меню/модалки/поповеры) рендерится поверх
// нативно, z-index работает (главное преимущество перед WebContentsView).
//
// Архитектура:
//  • main (BrowserManager) — источник истины: реестр табов, навигация,
//    AI-тулы. Пушит BROWSER_TAB_STATE при изменениях.
//  • Здесь: таб-стрип браузера, адресная строка, назад/вперёд/обновление.
//  • Регистрация: каждый webview при did-attach регистрируется в main
//    (browser:registerTab) — дальше всем управляет main.
//  • Keep-alive: webview'ы не анмаунтятся при переключении активного таба
//    (display:none) — состояние страниц живёт. При закрытии правой панели
//    (панель целиком) — тоже (mountedPanels в RightPanel).
//
// Расширения (фаза 4): кнопка-пазл в тулбаре → ExtensionsPopover.

import { useEffect, useRef, useState, useCallback, memo, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useShallow } from 'zustand/react/shallow'
import AppIcon from '../AppIcon/AppIcon'
import { useBrowserStore, type BrowserTab } from '../../../store/browser.store'
import { useUIStore } from '../../../store/ui.store'
import BrowserExtensionsPopover from './BrowserExtensions'
import BrowserImportDialog from './BrowserImportDialog'
import BrowserCreateProfileDialog from './BrowserCreateProfileDialog'
import BrowserDeleteProfileDialog from './BrowserDeleteProfileDialog'
import type { WebviewTag as WebviewElement } from 'electron'
import './BrowserPanel.css'

const browserErrorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

const compactText = (value: string, maxLength = 56) =>
  value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value

const compactUrl = (value: string) => {
  try {
    const url = new URL(value)
    return compactText(`${url.hostname}${url.pathname === '/' ? '' : url.pathname}${url.search ? '?…' : ''}`)
  } catch {
    return compactText(value)
  }
}

const tabLabel = (tab: BrowserTab) => tab.title || compactUrl(tab.url) || 'Новая вкладка'

/** Хост webview-элемента. Монтируется пока таб жив; при idle-discard
 *  анмаунтится (guest-процесс умирает), при восстановлении таба создаётся
 *  ЗАНОВО — свежий mount → did-attach → registerTab перевешивает
 *  слушатели на новый guest-процесс. Поэтому логика attach живёт здесь,
 *  а не в родителе.
 *
 *  memo с полевым компаратором: main мутирует entry-объекты на месте
 *  (Object.assign) — ссылка не меняется, дефолтный shallow-компаратор
 *  заморозил бы UI. Сравниваем значимые поля: ре-рендер только когда
 *  что-то из них реально изменилось (пуши идут пачками). */
const WebviewHost = memo(function WebviewHost({ tab, isActive }: { tab: BrowserTab; isActive: boolean }) {
  const ref = useRef<WebviewElement>(null)
  const registered = useRef(false)

  // src-атрибут: mount + обновления ТОЛЬКО пока guest не attached.
  useEffect(() => {
    const wv = ref.current
    if (!wv) return
    const url = tab.url && tab.url !== 'about:blank' ? tab.url : 'about:blank'
    let attached = false
    try { wv.getWebContentsId(); attached = true } catch { attached = false }
    // webview без src не создаёт guest-процесс вообще (белый экран) —
    // поэтому на mount src ставится всегда; дальше — только не-attached.
    if (!attached && wv.getAttribute('src') !== url) {
      wv.setAttribute('src', url)
    }
  }, [tab.url])

  useEffect(() => {
    const wv = ref.current
    if (!wv) return

    const onAttach = () => {
      if (registered.current) return
      // getWebContentsId бросает, пока guest-процесс не создан — НЕ ставим
      // registered.current до успешного получения id, иначе ранний вызов
      // (mount) навсегда заблокирует регистрацию: did-attach позже уйдёт
      // в ранний return, реестр main останется с webContentsId=-1.
      let wcId: number
      try {
        wcId = wv.getWebContentsId()
      } catch {
        return // ещё не attached — ждём did-attach/dom-ready
      }
      registered.current = true
      window.syntee.browser.registerTab(tab.tabId, wcId).catch(e => {
        registered.current = false // Allow dom-ready to retry a failed attach request.
        console.error('[BrowserPanel] registerTab failed:', e)
      })
    }

    // did-attach стреляет раньше dom-ready (guest создан) — регистрируем
    // как можно раньше, дальше main управляет через webContents.fromId.
    wv.addEventListener('did-attach', onAttach)
    wv.addEventListener('dom-ready', onAttach)
    // События могли прийти до подписки — пробуем сразу (getWebContentsId
    // кидает, если guest ещё не создан — тогда просто ждём did-attach).
    onAttach()

    return () => {
      wv.removeEventListener('did-attach', onAttach)
      wv.removeEventListener('dom-ready', onAttach)
      if (registered.current) {
        // Выгруженный (discarded) таб живёт в реестре main — webview уходит,
        // запись остаётся (восстановится при tab_select). При обычном
        // закрытии таб уже удалён из реестра (browser:closeTab) — повторный
        // unregister в main это no-op.
        // IPC pushes clone tab objects; the effect closure is NOT updated when
        // main mutates an entry. Read the current store before removing the tab.
        const latest = useBrowserStore.getState().tabs.find(t => t.tabId === tab.tabId)
        if (!latest?.discarded) {
          window.syntee.browser.unregisterTab(tab.tabId).catch(() => { /* ok */ })
        }
        registered.current = false
      }
    }
    // Cleanup reads discarded from the store, not the captured tab object.
    // Changing discarded in deps would unregister mid discard/restore cycle.
  }, [tab.tabId])

  return (
    <webview
      ref={ref}
      className="browser-webview"
      // eslint-disable-next-line react/no-unknown-property -- Electron webview-атрибуты (custom element)
      partition={tab.partition ?? 'persist:syntee-browser'}
      // Без allowpopups webview блокирует target=_blank / window.open НА
      // УРОВНЕ КОНТЕНТА — setWindowOpenHandler в main даже не вызывается
      // (ссылки «открыть в новой вкладке» молча не открывались). С атрибутом
      // вызывается хендлер → deny + новый таб панели.
      // eslint-disable-next-line react/no-unknown-property -- Electron webview-атрибут (custom element)
      allowpopups={true}
      style={{ display: isActive ? 'flex' : 'none', flex: 1, width: '100%' }}
    />
  )
}, (a, b) =>
  a.isActive === b.isActive
  && a.tab.tabId === b.tab.tabId
  && a.tab.url === b.tab.url
  && a.tab.title === b.tab.title
  && a.tab.loading === b.tab.loading
  && a.tab.favicon === b.tab.favicon
  && a.tab.discarded === b.tab.discarded
  && a.tab.canGoBack === b.tab.canGoBack
  && a.tab.canGoForward === b.tab.canGoForward
)

/** Один таб браузера: webview (живой) или заглушка (выгружен idle-discard).
 *  Монтируется при появлении в реестре, НЕ анмаунтится при переключении
 *  (keep-alive). */
function BrowserTabView({ tab, isActive }: { tab: BrowserTab; isActive: boolean }) {
  if (tab.discarded) {
    return (
      <div
        className="browser-tab-discarded"
        style={{ display: isActive ? 'flex' : 'none' }}
      >
        <AppIcon name="globe" size="sm" />
        <span>Вкладка приостановлена. Выберите её, чтобы продолжить.</span>
      </div>
    )
  }
  return <WebviewHost tab={tab} isActive={isActive} />
}

export default function BrowserPanel() {
  const { tabs, activeTabId, urlDraft, urlFocused, setUrlDraft, setUrlFocused } = useBrowserStore(
    useShallow(s => ({ tabs: s.tabs, activeTabId: s.activeTabId, urlDraft: s.urlDraft, urlFocused: s.urlFocused, setUrlDraft: s.setUrlDraft, setUrlFocused: s.setUrlFocused })),
  )
  /** Агент сейчас выполняет browser_* тул → бейдж «AI» в тулбаре. */
  const agentActiveTool = useBrowserStore(s => s.agentActiveTool)
  const [extOpen, setExtOpen] = useState(false)
  const [profiles, setProfiles] = useState<Array<{ id: string; name: string }>>([])
  const [activeProfileId, setActiveProfileId] = useState('default')
  const [profileOpen, setProfileOpen] = useState(false)
  const [createProfileOpen, setCreateProfileOpen] = useState(false)
  const [deleteProfile, setDeleteProfile] = useState<{ id: string; name: string } | null>(null)
  const [dataDialog, setDataDialog] = useState<'import' | 'bookmarks' | 'history' | null>(null)
  const [chromeOpen, setChromeOpen] = useState(false)
  const [chromeState, setChromeState] = useState<{ available: boolean; profiles: Array<{ id: string; name: string }> } | null>(null)
  const [chromeLoading, setChromeLoading] = useState(false)
  const [chromeBusy, setChromeBusy] = useState(false)
  const [chromeError, setChromeError] = useState<string | null>(null)
  const [panelError, setPanelError] = useState<string | null>(null)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [panelLoading, setPanelLoading] = useState(true)
  const tabStripRef = useRef<HTMLDivElement>(null)
  const profileButtonRef = useRef<HTMLButtonElement>(null)
  const profileMenuRef = useRef<HTMLDivElement>(null)
  /** Якорь поповера расширений — элемент кнопки (ставится в onClick, не в render). */
  const [extAnchor, setExtAnchor] = useState<HTMLButtonElement | null>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)

  // Эффективный активный таб: activeTabId из main, fallback на первый
  // (при boot-restore activeTabId может быть null — иначе ВСЕ webview
  // получают display:none → белый экран).
  const activeId = activeTabId ?? tabs[0]?.tabId ?? null
  const activeTab = tabs.find(t => t.tabId === activeId) ?? null

  // ── Профили браузера ──
  useEffect(() => {
    let cancelled = false
    window.syntee.browser.profilesList().then(s => {
      if (cancelled) return
      setProfiles(s.profiles)
      setActiveProfileId(s.activeId)
    }).catch(error => {
      if (!cancelled) setProfileError(browserErrorMessage(error, 'Не удалось загрузить профили'))
    })
    return () => { cancelled = true }
  }, [])

  const switchProfile = useCallback(async (id: string) => {
    if (id === activeProfileId) { setProfileOpen(false); return }
    setProfileError(null)
    try {
      if (await window.syntee.browser.profilesSwitch(id)) {
        setActiveProfileId(id)
        setProfileOpen(false)
        const state = await window.syntee.browser.getState()
        useBrowserStore.getState().setTabs(state.tabs, state.activeTabId)
      }
    } catch (error) {
      setProfileError(browserErrorMessage(error, 'Не удалось переключить профиль'))
    }
  }, [activeProfileId])

  const handleProfileMenuKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setProfileOpen(false)
      profileButtonRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(profileMenuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    if (!items.length) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const offset = event.key === 'ArrowUp' ? -1 : 1
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + offset + items.length) % items.length
    items[next]?.focus()
  }, [])

  const createProfile = useCallback(async (name: string) => {
    const profile = await window.syntee.browser.profilesCreate(name)
    setProfiles(current => [...current, profile])
    await switchProfile(profile.id)
  }, [switchProfile])

  const confirmDeleteProfile = useCallback(async () => {
    if (!deleteProfile || deleteProfile.id === 'default') return
    const result = await window.syntee.browser.profilesDelete(deleteProfile.id)
    const state = await window.syntee.browser.profilesList()
    setProfiles(state.profiles)
    setActiveProfileId(result.activeId)
    setDeleteProfile(null)
    const tabsState = await window.syntee.browser.getState()
    useBrowserStore.getState().setTabs(tabsState.tabs, tabsState.activeTabId)
  }, [deleteProfile])

  // ── Подписка на push состояния табов из main ──
  useEffect(() => {
    let cancelled = false
    const off = window.syntee.browser.onTabState(state => {
      useBrowserStore.getState().setTabs(state.tabs, state.activeTabId)
      if (state.tabs.length > 0) {
        setPanelError(null)
        setPanelLoading(false)
      }
    })

    const loadTabs = async () => {
      setPanelLoading(true)
      setPanelError(null)
      try {
        let state = await window.syntee.browser.getState()
        if (cancelled) return
        if (state.tabs.length === 0) {
          await window.syntee.browser.newTab()
          state = await window.syntee.browser.getState()
        }
        if (!cancelled) {
          useBrowserStore.getState().setTabs(state.tabs, state.activeTabId)
          setPanelLoading(false)
        }
      } catch (error) {
        if (!cancelled) {
          setPanelError(browserErrorMessage(error, 'Не удалось загрузить вкладки браузера'))
          setPanelLoading(false)
        }
      }
    }

    void loadTabs()
    return () => { cancelled = true; off() }
  }, [])

  // ── Черновик адресной строки следует за активным табом ──
  // Пока инпут НЕ в фокусе — обновляем на каждый URL-пуш (навигация
  // агентом, кнопками, ссылками, target=_blank). Раньше синкался только
  // при ПУСТОМ черновике → после первой загрузки поле навсегда
  // показывало стартовый google. В фокусе — не трогаем (юзер печатает).
  useEffect(() => {
    if (!urlFocused) {
      setUrlDraft(activeTab?.url && activeTab.url !== 'about:blank' ? activeTab.url : '')
    }
  }, [activeTab?.url, urlFocused, setUrlDraft])

  // ── Видимость браузера → main (мьют звука невидимых табов) ──
  // Браузер виден = правая панель открыта + таб «Браузер» активен + есть
  // активный таб браузера. Иначе (панель закрыта / другой таб панели) —
  // звук гасится у всех webview: фоновые видео не орут из закрытой панели.
  const panelOpen = useUIStore(s => s.agentPanelOpen)
  const panelTab = useUIStore(s => s.agentPanelTab)
  useEffect(() => {
    const visible = panelOpen && panelTab === 'browser' ? (activeId ?? null) : null
    window.syntee.browser.setVisibleTab(visible).catch(() => { /* ок */ })
  }, [panelOpen, panelTab, activeId])

  const runBrowserAction = useCallback((action: () => Promise<unknown>, fallback: string) => {
    setPanelError(null)
    void action().catch(error => {
      setPanelError(browserErrorMessage(error, fallback))
    })
  }, [])

  const handleNavigate = useCallback(() => {
    const url = urlDraft.trim()
    if (!url || !activeTab) return
    runBrowserAction(
      () => window.syntee.browser.navigate(activeTab.tabId, url),
      'Не удалось открыть адрес',
    )
    urlInputRef.current?.blur()
  }, [urlDraft, activeTab, runBrowserAction])

  const handleNewTab = useCallback(() => {
    runBrowserAction(() => window.syntee.browser.newTab(), 'Не удалось создать вкладку')
  }, [runBrowserAction])

  const openChromeDialog = useCallback(async () => {
    setProfileOpen(false); setChromeOpen(true); setChromeLoading(true); setChromeError(null)
    try { setChromeState(await window.syntee.browser.chromeProfiles()) } catch (e) { setChromeError(e instanceof Error ? e.message : 'Не удалось найти Chrome') }
    finally { setChromeLoading(false) }
  }, [])
  const launchChrome = useCallback(async (profileId: string) => {
    setChromeBusy(true); setChromeError(null)
    try {
      let safeUrl: string | undefined
      try { if (activeTab?.url && ['http:', 'https:'].includes(new URL(activeTab.url).protocol)) safeUrl = activeTab.url } catch { /* about:blank or invalid draft */ }
      const result = await window.syntee.browser.chromeOpen(profileId, safeUrl)
      if (!result.ok) setChromeError(result.error || 'Не удалось открыть Chrome')
      else setChromeOpen(false)
    } catch (e) { setChromeError(e instanceof Error ? e.message : 'Не удалось открыть Chrome') }
    finally { setChromeBusy(false) }
  }, [activeTab])

  const handleCloseTab = useCallback((tabId: string) => {
    runBrowserAction(() => window.syntee.browser.closeTab(tabId), 'Не удалось закрыть вкладку')
  }, [runBrowserAction])

  const handleSelectTab = useCallback((tabId: string) => {
    runBrowserAction(() => window.syntee.browser.selectTab(tabId), 'Не удалось переключить вкладку')
  }, [runBrowserAction])

  const retryTabs = useCallback(() => {
    setPanelError(null)
    setPanelLoading(true)
    window.syntee.browser.getState().then(state => {
      useBrowserStore.getState().setTabs(state.tabs, state.activeTabId)
      setPanelLoading(false)
    }).catch(error => {
      setPanelError(browserErrorMessage(error, 'Не удалось загрузить вкладки браузера'))
      setPanelLoading(false)
    })
  }, [])

  const handleTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!tabs.length) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextTab = tabs[nextIndex]
    tabStripRef.current?.querySelector<HTMLButtonElement>(`[data-tab-index="${nextIndex}"]`)?.focus()
    if (nextTab) handleSelectTab(nextTab.tabId)
  }, [handleSelectTab, tabs])

  return (
      <div className="browser-panel" aria-busy={panelLoading}>
      {/* ── Тулбар: навигация + адресная строка + расширения ── */}
      <div className="browser-toolbar" role="toolbar" aria-label="Управление браузером">
        {/* Агент управляет браузером прямо сейчас */}
        {agentActiveTool && (
          <div
            className="browser-ai-badge"
            title={`AI выполняет: ${agentActiveTool}`}
          >
            <span className="browser-ai-badge__dot" />
            AI
          </div>
        )}
        <button
          className="browser-nav-btn"
          aria-label="Назад"
          disabled={!activeTab?.canGoBack}
          onClick={() => activeTab && window.syntee.browser.back(activeTab.tabId)}
        >
          <AppIcon name="chevronLeft" size="xs" />
        </button>
        <button
          className="browser-nav-btn"
          aria-label="Вперёд"
          disabled={!activeTab?.canGoForward}
          onClick={() => activeTab && window.syntee.browser.forward(activeTab.tabId)}
        >
          <AppIcon name="chevronRight" size="xs" />
        </button>
        <button
          className="browser-nav-btn"
          aria-label={activeTab?.loading ? 'Остановить загрузку' : 'Обновить'}
          onClick={() => activeTab && window.syntee.browser.reload(activeTab.tabId)}
        >
          <AppIcon name="refreshCw" size="xs" />
        </button>

        <div className="browser-url-wrap" aria-busy={activeTab?.loading ?? false}>
          {activeTab?.loading ? (
            <span className="browser-url-spinner" aria-label="Страница загружается" role="status" />
          ) : (
            <AppIcon name="lock" size="xs" className="browser-url-icon" />
          )}
          <input
            ref={urlInputRef}
            className="browser-url-input"
            aria-label="Поиск или адрес страницы"
            value={urlDraft}
            onChange={e => setUrlDraft(e.target.value)}
            onFocus={e => { setUrlFocused(true); e.target.select() }}
            onBlur={() => setUrlFocused(false)}
            onKeyDown={e => { if (e.key === 'Enter') handleNavigate() }}
            placeholder="Поиск или адрес"
            spellCheck={false}
          />
        </div>

        <div className="browser-profile-wrap">
          <button
            ref={profileButtonRef}
            className="browser-profile-btn"
            aria-label={`Профиль браузера: ${profiles.find(p => p.id === activeProfileId)?.name ?? 'Личный'}`}
            aria-expanded={profileOpen}
            aria-haspopup="menu"
            onClick={() => setProfileOpen(v => !v)}
          >
            <AppIcon name="user" size="xs" />
            <span>{profiles.find(p => p.id === activeProfileId)?.name ?? 'Личный'}</span>
          </button>
          {profileOpen && (
            <div
              ref={profileMenuRef}
              className="browser-profile-menu"
              role="menu"
              aria-label="Профили браузера"
              onKeyDown={handleProfileMenuKeyDown}
            >
              {profileError && (
                <div className="browser-panel-error" role="alert">
                  <span>{profileError}</span>
                  <button type="button" onClick={() => setProfileError(null)} aria-label="Скрыть ошибку">×</button>
                </div>
              )}
              {profiles.map(profile => (
                <div key={profile.id} className="browser-profile-row">
                  <button role="menuitemradio" aria-checked={profile.id === activeProfileId} className={profile.id === activeProfileId ? 'is-active' : ''} onClick={() => switchProfile(profile.id)}>
                    {profile.id === activeProfileId ? '✓ ' : ''}{profile.name}
                  </button>
                  {profile.id !== 'default' && <button type="button" role="menuitem" aria-label={`Удалить профиль ${profile.name}`} onClick={() => { setProfileOpen(false); setDeleteProfile(profile) }}>×</button>}
                </div>
              ))}
              <div className="browser-profile-divider" />
              <button role="menuitem" onClick={() => { setProfileOpen(false); setCreateProfileOpen(true) }}>＋ Создать профиль</button>
              {activeProfileId !== 'default' && (
                <button role="menuitem" onClick={() => { setProfileOpen(false); setDeleteProfile(profiles.find(p => p.id === activeProfileId) ?? null) }}>Удалить профиль</button>
              )}
              <button role="menuitem" onClick={openChromeDialog}>🌐 Открыть Chrome / Chromium</button>
              <button role="menuitem" onClick={() => { setProfileOpen(false); setDataDialog('import') }}>↓ Импортировать</button>
              <div className="browser-profile-divider" />
              <button role="menuitem" onClick={() => { setProfileOpen(false); setDataDialog('bookmarks') }}>Закладки</button>
              <button role="menuitem" onClick={() => { setProfileOpen(false); setDataDialog('history') }}>История</button>
            </div>
          )}
        </div>
        <button
          className="browser-nav-btn"
          aria-label="Расширения браузера"
          aria-expanded={extOpen}
          onClick={e => {
            setExtAnchor(e.currentTarget)
            setExtOpen(v => !v)
          }}
        >
          <AppIcon name="puzzle" size="xs" />
        </button>
        <button
          className="browser-nav-btn"
          aria-label="Новая вкладка"
          onClick={handleNewTab}
        >
          <AppIcon name="plus" size="xs" />
        </button>
      </div>

      {/* ── Таб-стрип браузера ── */}
      {tabs.length > 1 && (
        <div className="browser-tabstrip" ref={tabStripRef} role="tablist" aria-label="Вкладки браузера">
          {tabs.map((t, index) => {
            const label = tabLabel(t)
            return (
              <div key={t.tabId} className={`browser-tab ${t.tabId === activeId ? 'browser-tab--active' : ''}`}>
                <button
                  className="browser-tab-select"
                  role="tab"
                  aria-selected={t.tabId === activeId}
                  aria-label={`${label}${t.loading ? ', загружается' : ''}`}
                  data-tab-index={index}
                  tabIndex={t.tabId === activeId ? 0 : -1}
                  onClick={() => handleSelectTab(t.tabId)}
                  onKeyDown={event => handleTabKeyDown(event, index)}
                >
                  {t.favicon ? (
                    <img src={t.favicon} alt="" className="browser-tab-favicon" />
                  ) : (
                    <AppIcon name="globe" size="xs" />
                  )}
                  <span className="browser-tab-title">{t.loading ? 'Загрузка…' : compactText(label, 30)}</span>
                </button>
                <button
                  className="browser-tab-close"
                  aria-label={`Закрыть ${label}`}
                  onClick={() => handleCloseTab(t.tabId)}
                >
                  <AppIcon name="x" size="xs" />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {/* ── Webview-контейнер (keep-alive) ── */}
      <div className="browser-content">
        {panelLoading && tabs.length === 0 && (
          <div className="browser-panel-status" role="status">Загрузка вкладок…</div>
        )}
        {panelError && (
          <div className="browser-panel-status browser-panel-status--error" role="alert">
            <span>{panelError}</span>
            <button type="button" onClick={retryTabs}>Повторить</button>
          </div>
        )}
        {tabs.map(t => (
          <BrowserTabView key={t.tabId} tab={t} isActive={t.tabId === activeId} />
        ))}
      </div>

      {createProfileOpen && (
        <BrowserCreateProfileDialog onClose={() => setCreateProfileOpen(false)} onCreate={createProfile} />
      )}
      {deleteProfile && (
        <BrowserDeleteProfileDialog profile={deleteProfile} onClose={() => setDeleteProfile(null)} onDelete={confirmDeleteProfile} />
      )}
      {chromeOpen && createPortal(
        <div className="browser-chrome-modal" role="dialog" aria-modal="true">
          <div className="browser-chrome-modal__card">
            <h3>Открыть Chrome / Chromium</h3>
            <p>Откроется внешнее окно браузера с выбранным профилем и его авторизациями.</p>
            {chromeLoading && <p>Поиск профилей…</p>}
            {!chromeLoading && chromeState && !chromeState.available && <p>Chrome или Chromium со стандартным каталогом профилей не найден.</p>}
            {!chromeLoading && chromeState?.profiles.map(profile => (
              <button key={profile.id} disabled={chromeBusy} onClick={() => launchChrome(profile.id)}>{chromeBusy ? 'Открытие…' : profile.name}</button>
            ))}
            {chromeError && <p role="alert">{chromeError}</p>}
            <button type="button" disabled={chromeBusy} onClick={() => setChromeOpen(false)}>Отмена</button>
          </div>
        </div>, document.body,
      )}

      {dataDialog && (
        <BrowserImportDialog
          mode={dataDialog}
          profileId={activeProfileId}
          onClose={() => setDataDialog(null)}
          onImported={async profile => {
            const state = await window.syntee.browser.profilesList()
            setProfiles(state.profiles)
            await switchProfile(profile.id)
          }}
        />
      )}

      {/* ── Поповер расширений (portal — поверх webview) ── */}
      {extOpen && (
        <BrowserExtensionsPopover
          anchorEl={extAnchor}
          onClose={() => setExtOpen(false)}
          onChanged={() => { /* расширения применяются к сессии сразу */ }}
        />
      )}
    </div>
  )
}
