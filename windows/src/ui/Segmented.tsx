export function Segmented<T extends string | number>({ label, options, value, change, disabled }: {
  label: string; options: readonly { value: T; label: string }[]; value: T; change: (value: T) => void; disabled?: boolean;
}) {
  return <div className="segmented" role="group" aria-label={label}>
    {options.map(option => <button type="button" key={option.value} aria-pressed={option.value === value} disabled={disabled}
      onClick={() => { if (option.value !== value) change(option.value); }}>{option.label}</button>)}
  </div>;
}
