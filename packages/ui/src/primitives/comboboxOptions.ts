export type EditableComboboxOption = {
  value: string
  label?: string
  detail?: string
}

export function filterEditableComboboxOptions(
  options: readonly EditableComboboxOption[],
  query: string | null,
): readonly EditableComboboxOption[] {
  const needle = query?.trim().toLocaleLowerCase()
  if (!needle) return options
  return options.filter(({ value, label, detail }) =>
    [value, label, detail].some((part) => part?.toLocaleLowerCase().includes(needle)),
  )
}
