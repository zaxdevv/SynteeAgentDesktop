import { motion, useReducedMotion } from 'framer-motion'
import './GlassCapsule.css'

const capsuleSpring = { type: 'spring' as const, stiffness: 340, damping: 33, mass: 0.75 }

export default function GlassCapsule({ layoutId }: { layoutId: string }) {
  const reduceMotion = useReducedMotion()
  return (
    <motion.span
      aria-hidden="true"
      className="workspace-capsule"
      layoutId={reduceMotion ? undefined : layoutId}
      initial={false}
      transition={capsuleSpring}
    />
  )
}
