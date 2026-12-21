import ModelPicker from '../ModelPicker/ModelPicker'
import './ModelSelector.css'

interface ModelSelectorProps {
  modelId: string
  providerId?: string
  onChange: (modelId: string, providerId: string) => void
}

/** Компактный выбор в чате. Назначение меняет только родитель через onChange. */
export default function ModelSelector({ modelId, providerId = '', onChange }: ModelSelectorProps) {
  return (
    <div className="model-selector">
      <ModelPicker chat value={modelId} providerId={providerId} onChange={onChange} />
    </div>
  )
}
