import { useEffect, useState } from "react";

import { Modal } from "../common/Modal";
import {
  DEFAULT_VOLUME_PROFILE,
  PROFILE_LIMITS,
  setVolumeProfileSettings,
  useVolumeProfileSettings,
  type VolumeProfileSettings,
} from "../../utils/volumeProfileSettings";

interface Props {
  open: boolean;
  onClose: () => void;
}

type NumberKey = keyof typeof PROFILE_LIMITS;

const NUMBERS: { key: NumberKey; label: string; hint: string }[] = [
  { key: "rows", label: "Rows", hint: "Price rows per profile. TradingView: 24." },
  { key: "valueArea", label: "Value area %", hint: "Share of the volume the value area holds, grown from the POC. Convention: 70." },
  { key: "width", label: "Width %", hint: "The widest row, as a share of its session's width (session) or of the chart (visible range)." },
];

/** A number field that only takes a whole number in range, on Enter or
 * leaving the field -- a half-typed value must not redraw the profile. */
function NumberRow({ label, hint, value, min, max, onCommit }: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  onCommit: (n: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (Number.isInteger(n) && n >= min && n <= max) onCommit(n);
    else setText(String(value));
  };
  return (
    <label className="strat-settings-row" title={hint}>
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </label>
  );
}

/** The volume profile's settings, for every chart; each change draws at once. */
export function VolumeProfileDialog({ open, onClose }: Props) {
  const settings = useVolumeProfileSettings();
  const update = (patch: Partial<VolumeProfileSettings>) => setVolumeProfileSettings({ ...settings, ...patch });

  return (
    <Modal open={open} title="Volume Profile — settings" onClose={onClose} modeless positionKey="volume-profile-settings">
      <div className="strat-settings">
        <label className="strat-settings-row" title="Session: one profile per trading day, drawn from its first candle. Visible range: one profile of the candles on screen, at the right edge, redrawn as you scroll. Daily and up always draw the visible range.">
          <span>Mode</span>
          <select value={settings.mode} onChange={(e) => update({ mode: e.target.value as VolumeProfileSettings["mode"] })}>
            <option value="session">Session</option>
            <option value="visible">Visible range</option>
          </select>
        </label>
        {NUMBERS.map((f) => (
          <NumberRow
            key={f.key}
            label={f.label}
            hint={f.hint}
            value={settings[f.key]}
            min={PROFILE_LIMITS[f.key].min}
            max={PROFILE_LIMITS[f.key].max}
            onCommit={(n) => update({ [f.key]: n })}
          />
        ))}
        <label className="strat-settings-row" title="Intraday charts: count only 09:30-16:00 ET, as TradingView's RTH chart. Off: premarket and after-hours too.">
          <span>Regular session only</span>
          <input type="checkbox" checked={settings.rthOnly} onChange={(e) => update({ rthOnly: e.target.checked })} />
        </label>
        <p className="strat-settings-note">
          Blue: value area. Grey: outside it. Red: POC, the price with the most volume. Intraday charts read the minute bars.
        </p>
        <div className="strat-settings-actions">
          <button type="button" className="row-action" onClick={() => setVolumeProfileSettings({ ...DEFAULT_VOLUME_PROFILE, on: settings.on })}>
            Defaults
          </button>
        </div>
      </div>
    </Modal>
  );
}
