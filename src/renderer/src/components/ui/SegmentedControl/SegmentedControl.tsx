import { useId, useRef } from 'react'
import GlassCapsule from '../GlassCapsule/GlassCapsule'
import './SegmentedControl.css'

export interface SegmentedOption {
  value: string
  label: string
}

export interface SegmentedControlProps {
  value: string
  onChange: (v: string) => void
  options: SegmentedOption[]
  /** Уникальный ключ для shared-layout анимации пилюли (авто по useId) */
  layoutKey?: string
}

/**
 * Segmented control (iOS/macOS style): один трек, активный сегмент —
 * скользящая пилюля через framer-motion layoutId. Заменяет ряды чипов
 * («Компактно / Комфорт / Просторно») — выглядит цельнее и понятнее.
 */
export default function SegmentedControl({ value, onChange, options, layoutKey }: SegmentedControlProps) {
  const autoId = useId()
  const lid = layoutKey ?? autoId
  const groupRef = useRef<HTMLDivElement>(null)

  const moveSelection = (currentValue: string, direction: 1 | -1) => {
    if (options.length < 2) return
    const currentIndex = Math.max(0, options.findIndex(o => o.value === currentValue))
    const nextIndex = (currentIndex + direction + options.length) % options.length
    onChange(options[nextIndex].value)
    requestAnimationFrame(() => {
      groupRef.current?.querySelector<HTMLButtonElement>(`[data-segment-value="${CSS.escape(options[nextIndex].value)}"]`)?.focus()
    })
  }

  return (
    <div ref={groupRef} className="ui-segmented" role="radiogroup">
      {options.map(o => (
        <button
          key={o.value}
          type="button"
          role="radio"
          tabIndex={value === o.value ? 0 : -1}
          data-segment-value={o.value}
          aria-checked={value === o.value}
          className={`ui-segmented__btn${value === o.value ? ' ui-segmented__btn--active' : ''}`}
          onClick={() => onChange(o.value)}
          onKeyDown={event => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
              event.preventDefault()
              moveSelection(o.value, 1)
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
              event.preventDefault()
              moveSelection(o.value, -1)
            } else if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault()
              const target = event.key === 'Home' ? options[0] : options[options.length - 1]
              onChange(target.value)
              requestAnimationFrame(() => {
                groupRef.current?.querySelector<HTMLButtonElement>(`[data-segment-value="${CSS.escape(target.value)}"]`)?.focus()
              })
            }
          }}
        >
          {value === o.value && (
            <GlassCapsule layoutId={`ui-segmented-${lid}`} />
          )}
          <span className="ui-segmented__label">{o.label}</span>
        </button>
      ))}
    </div>
  )
}
