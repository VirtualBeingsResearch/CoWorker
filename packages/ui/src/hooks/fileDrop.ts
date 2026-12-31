import { useRef, useState, type DragEvent } from 'react'

function hasFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === 'Files') return true
    }
  }
  return false
}

export type FileDropOptions = {
  disabled?: boolean
  onDropFiles: (files: readonly File[]) => void
}

export function useFileDrop({ disabled = false, onDropFiles }: FileDropOptions) {
  const [active, setActive] = useState(false)
  const depth = useRef(0)

  function reset() {
    depth.current = 0
    setActive(false)
  }

  function onDragEnter(event: DragEvent<HTMLElement>) {
    if (disabled || !hasFiles(event.dataTransfer)) return
    event.preventDefault()
    depth.current += 1
    setActive(true)
  }

  function onDragOver(event: DragEvent<HTMLElement>) {
    if (disabled || !hasFiles(event.dataTransfer)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (!active) setActive(true)
  }

  function onDragLeave(event: DragEvent<HTMLElement>) {
    if (disabled) return
    if (depth.current > 0) depth.current -= 1
    if (depth.current === 0) setActive(false)
    const related = event.relatedTarget
    if (related instanceof Node && !event.currentTarget.contains(related)) {
      reset()
    }
  }

  function onDrop(event: DragEvent<HTMLElement>) {
    if (disabled || !hasFiles(event.dataTransfer)) {
      reset()
      return
    }
    event.preventDefault()
    const files = Array.from(event.dataTransfer?.files ?? [])
    reset()
    if (files.length > 0) onDropFiles(files)
  }

  return {
    active: disabled ? false : active,
    handlers: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
  }
}
