import { FormControl, InputLabel, MenuItem, Select } from '@mui/material';
import { TRACKER_PRESETS, LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../../util/translateUtils.js';

export interface TrackerPresetPickerProps {
  value?: string;
  disabled?: boolean;
  headerOwned?: boolean;
  onChange: (trackerPresetId?: string) => void;
}

export const TrackerPresetPicker = ({
  value,
  disabled = false,
  headerOwned = false,
  onChange,
}: TrackerPresetPickerProps) => (
  <FormControl fullWidth size="small">
    <InputLabel id="tracker-preset-label">{getLangText(LANG_KEYS.TRACKER_PRESET)}</InputLabel>
    <Select
      MenuProps={headerOwned ? { id: 'chat-header-tracker-select' } : undefined}
      labelId="tracker-preset-label"
      value={value ?? ''}
      label={getLangText(LANG_KEYS.TRACKER_PRESET)}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value || undefined)}
    >
      <MenuItem value="">
        <em>{getLangText(LANG_KEYS.TRACKER_PRESET_NONE)}</em>
      </MenuItem>
      {value && !TRACKER_PRESETS.some((preset) => preset.id === value) ? (
        <MenuItem value={value} disabled>
          {getLangText(LANG_KEYS.TRACKER_PRESET_UNAVAILABLE)}
        </MenuItem>
      ) : null}
      {TRACKER_PRESETS.map((preset) => (
        <MenuItem key={preset.id} value={preset.id}>
          {preset.name}
        </MenuItem>
      ))}
    </Select>
  </FormControl>
);
