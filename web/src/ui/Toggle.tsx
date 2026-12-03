import { useId, type ReactNode } from 'react';

/** Toggle (`.toggle`): a switch. */
export function Toggle({ checked, onChange, label, labelledBy, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; labelledBy?: string; disabled?: boolean }) {
  return <button type="button" role="switch" className="toggle" aria-checked={checked} aria-label={label} aria-labelledby={labelledBy} disabled={disabled} onClick={() => onChange(!checked)} />;
}

/** CheckRow (`.check-row`): switch · label · description. */
export function CheckRow({ checked, onChange, label, description }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; description?: ReactNode }) {
  const id = useId();
  return (
    <div className="check-row">
      <Toggle checked={checked} onChange={onChange} labelledBy={id} />
      <div className="b">
        <div id={id}>{label}</div>
        {description && <div className="ds">{description}</div>}
      </div>
    </div>
  );
}
