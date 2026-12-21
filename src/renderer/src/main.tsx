import React, { Component, type ErrorInfo, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import logoUrl from './assets/syntee-logo.svg'
import './components/ui/BootScreen/BootScreen.css'
import './styles/fonts.css'
import './styles/globals.css'
import '@xterm/xterm/css/xterm.css'
const isTrayMenuRoute = window.location.hash.replace('#/', '') === 'tray-menu'

// Типизация window.syntee
declare global {
  interface Window {
    syntee: import('../../preload/index.d').SynteeAPI
  }
}

// Трей-меню — отдельное лёгкое окно (#/tray-menu). Рендерим TrayMenuApp
// НАПРЯМУЮ, минуя App, чтобы не запускать messenger WS / gateway polling /
// chat preload в этом окне (это frameless-меню, ему нужен только UI).
/**
 * Страховка от зависания inline #boot-splash при падении React.
 *
 * Inline-сплэш из index.html удаляется только когда React монтируется через
 * createRoot().render() (он заменяет детей #root). Если во время рендера App
 * произойдёт исключение, React не смонтируется и #boot-splash останется на
 * экране навсегда — пользователь увидит зависший логотип без способа
 * восстановиться. Этот boundary ловит ошибку, убирает #boot-splash вручную и
 * показывает fallback с кнопкой перезагрузки.
 */
class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Убираем зависший inline-сплэш — React не смог его заменить.
    document.getElementById('boot-splash')?.remove()
    const details = `${error.stack ?? String(error)}\n${info.componentStack ?? ''}`
    // Не допускаем необработанного отказа IPC-попытки записи ошибки в журнал.
    void window.syntee?.system?.logError?.(String(error), details).catch(logError => {
      console.error('[boot] failed to log renderer error:', logError)
    })
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div style={{
          position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: 20,
          background: '#0e0e12', color: '#fff', fontFamily: 'var(--font-family, system-ui, sans-serif)',
          textAlign: 'center', padding: 24, zIndex: 9999,
        }}>
          <img src={logoUrl} width={56} height={56} alt="Syntee" />
          <div style={{ fontSize: 18, fontWeight: 600 }}>Что-то пошло не так</div>
          <div style={{ fontSize: 13, opacity: 0.6, maxWidth: 360 }}>
            Приложение столкнулось с неожиданной ошибкой при запуске.
          </div>
          <button
            onClick={() => window.location.reload()}
            style={{
              marginTop: 8, padding: '10px 20px', borderRadius: 8,
              border: '1px solid rgba(255,255,255,0.18)',
              background: 'rgba(255,255,255,0.06)', color: '#fff',
              fontSize: 14, fontWeight: 500, cursor: 'pointer',
            }}
          >
            Перезагрузить
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function BootLoadFailure({ message }: { message: string }) {
  return (
    <div style={{
      position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', gap: 20,
      background: '#0e0e12', color: '#fff', fontFamily: 'var(--font-family, system-ui, sans-serif)',
      textAlign: 'center', padding: 24, zIndex: 9999,
    }}>
      <img src={logoUrl} width={56} height={56} alt="Syntee" />
      <div style={{ fontSize: 18, fontWeight: 600 }}>Не удалось загрузить окно</div>
      <div style={{ fontSize: 13, opacity: 0.6, maxWidth: 360 }}>{message}</div>
      <button
        onClick={() => window.location.reload()}
        style={{
          marginTop: 8, padding: '10px 20px', borderRadius: 8,
          border: '1px solid rgba(255,255,255,0.18)',
          background: 'rgba(255,255,255,0.06)', color: '#fff',
          fontSize: 14, fontWeight: 500, cursor: 'pointer',
        }}
      >
        Перезагрузить
      </button>
    </div>
  )
}

function showBootLoadFailure(root: ReactDOM.Root, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error('[boot] renderer entry import failed:', error)
  try {
    const logRequest = window.syntee?.system?.logError?.(message, error instanceof Error ? error.stack : undefined)
    void logRequest?.catch(logError => console.error('[boot] failed to log import error:', logError))
  } catch (logError) {
    console.error('[boot] failed to log import error:', logError)
  }
  root.render(
    <React.StrictMode>
      <RootErrorBoundary><BootLoadFailure message={message} /></RootErrorBoundary>
    </React.StrictMode>
  )
}

// Заглушка для браузерного режима (вне Electron)
if (!window.syntee) {
  const noop = () => Promise.resolve()
  const mockStore: Record<string, unknown> = {
    theme: 'dark', accentColor: '#ffffff', userName: '',
    apiKey: '', apiEndpoint: '',
    mainModel: 'claude-sonnet-4-6', sidebarOpen: true,
    firstRunComplete: true,
  }
  window.syntee = {
    window: { hide: noop, minimize: noop, show: noop },
    settings: {
      get: (key: string) => Promise.resolve(mockStore[key]),
      set: (key: string, val: unknown) => { mockStore[key] = val; return Promise.resolve() },
      getAll: () => Promise.resolve(mockStore),
    },
    bgImage: {
      save: () => Promise.resolve(null),
      load: () => Promise.resolve(null),
      clear: () => Promise.resolve(true),
    },
    fonts: {
      import: () => Promise.resolve(null),
      list: () => Promise.resolve([]),
      read: () => Promise.resolve(null),
      delete: () => Promise.resolve(false),
    },
    system: {
      info: () => Promise.resolve({ platform: 'win32', version: '10', appVersion: '0.1.0' }),
      logError: noop,
    },
    overlay: { show: noop, hide: noop, getDisplays: () => Promise.resolve([]),
      captureScreen: () => Promise.resolve([]),
      analyze: noop, saveScreenshot: () => Promise.resolve('') },
    spotlight: { show: noop, hide: noop, expand: noop, collapse: noop },
    trayMenu: { hide: noop, action: noop, getMeta: () => Promise.resolve({ version: '0.0.0' }) },
    voice: { start: noop, stop: noop },
    chat: {
      getAll: () => Promise.resolve([]),
      create: () => Promise.resolve({ id: 'mock', title: 'Новый чат', createdAt: Date.now(), isIncognito: 0, isPinned: 0 }),
      getMessages: () => Promise.resolve([]),
      send: () => Promise.resolve(null),
      delete: noop,
      rename: noop,
      pin: noop,
      unpin: noop,
      reloadClient: noop,
    },
    memory: {
      getAll: () => Promise.resolve([]),
      save: () => Promise.resolve(null),
      delete: () => Promise.resolve(true),
      search: () => Promise.resolve([]),
    },
    agent: {
      overview: () => Promise.resolve([]),
      run: () => Promise.resolve({ started: true }),
      cancel: () => Promise.resolve({ cancelled: true }),
    },
    on: (_ch: string, _cb: (...args: unknown[]) => void) => () => {},
    off: noop,
    once: noop,
  } as unknown as typeof window.syntee
}

// Предотвращаем навигацию окна при drag&drop файлов из ОС.
// Без этого Electron открывает file:// URL вместо drop-события.
// Chat-input-box имеет собственные handlers (с stopPropagation), поэтому
// эти document-level listeners срабатывают только для drop вне инпута.
document.addEventListener('dragover', (e) => e.preventDefault())
document.addEventListener('drop', (e) => e.preventDefault())

const root = ReactDOM.createRoot(document.getElementById('root')!)
const render = (Component: React.LazyExoticComponent<React.ComponentType>) => {
  root.render(
    <React.StrictMode>
      <RootErrorBoundary>
        <React.Suspense fallback={null}><Component /></React.Suspense>
      </RootErrorBoundary>
    </React.StrictMode>
  )
}

// App and its large dependency tree are fetched only after the HTML splash has
// painted. This leaves file:// splash visible while Electron streams the chunk.
if (isTrayMenuRoute) {
  void import('./pages/TrayMenu/TrayMenuApp')
    .then(({ default: TrayMenuApp }) => render(React.lazy(() => Promise.resolve({ default: TrayMenuApp }))))
    .catch(error => showBootLoadFailure(root, error))
} else {
  requestAnimationFrame(() => {
    void import('./App')
      .then(({ default: App }) => render(React.lazy(() => Promise.resolve({ default: App }))))
      .catch(error => showBootLoadFailure(root, error))
  })
}
