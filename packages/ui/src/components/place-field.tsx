import { useListedWorkspace, placeName } from '../lib/session';
import { Select } from './select';

/**
 * Where something new goes: your own, or the workspace this browser is in. With no workspace there
 * is one place, so there is nothing to ask.
 */
export function PlaceField({
  value,
  onChange,
}: {
  /** A workspace's id, or null for your own. */
  value: string | null;
  onChange: (place: string | null) => void;
}) {
  const workspace = useListedWorkspace();
  if (!workspace) return null;
  return (
    <label className="flex flex-col gap-1.5">
      <span className="instrument">Goes in</span>
      <Select
        className="field"
        value={value ?? ''}
        onValueChange={(next) => onChange(next || null)}
        options={[
          { value: '', label: placeName(null) },
          { value: workspace.id, label: workspace.name },
        ]}
      />
      <span className="note">
        {value
          ? `Everyone in ${workspace.name} will see it.`
          : 'Only you see it, until you share it.'}
      </span>
    </label>
  );
}
