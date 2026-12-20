import { useEffect, useState } from "react";

import {
  DEFAULT_STRUCTURE_SETTINGS,
  SWING_LENGTH_MAX,
  SWING_LENGTH_MIN,
  setStructureSettings,
  useStructureSettings,
  type StructureSettings,
} from "../../utils/structureSettings";
import { Modal } from "../common/Modal";

type Toggle = Exclude<keyof StructureSettings, "swingLength" | "extendedHours">;

const TOGGLES: { key: Toggle; label: string; hint: string }[] = [
  { key: "swing", label: "Swing structure", hint: "Solid lines: BOS and CHoCH of the large swings, by the swing length below." },
  { key: "internal", label: "Internal structure", hint: "Dashed lines: the same for the small swings, 5 candles." },
  {
    key: "blocks",
    label: "Order blocks",
    hint: "The candle a break's move came from, blue for buying and rose for selling, until price trades through it. The newest five of each structure shown.",
  },
  {
    key: "gaps",
    label: "Fair value gaps",
    hint: "Where a large candle left prices untraded between its neighbours, green up and amber down, until price trades through it. The newest five.",
  },
  { key: "equals", label: "Equal highs / lows", hint: "EQH / EQL, dotted: two small swing points in a row at about the same price." },
  {
    key: "extremes",
    label: "Strong / weak high, low",
    hint: "The highest high and lowest low since the last large swings, to the right edge. In a downtrend the high is the strong one and the low the weak one, in an uptrend the other way round.",
  },
  { key: "swingPoints", label: "Swing points", hint: "HH, HL, LH and LL at the large swings. Known only once the swing length in candles has passed." },
];

/** The market structure study's settings, for every chart that shows it. */
export function StructureSettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const settings = useStructureSettings();
  const [lengthText, setLengthText] = useState(String(settings.swingLength));
  useEffect(() => setLengthText(String(settings.swingLength)), [settings.swingLength, open]);

  const commitLength = () => {
    const n = Number(lengthText);
    if (Number.isInteger(n) && n >= SWING_LENGTH_MIN && n <= SWING_LENGTH_MAX) {
      setStructureSettings({ ...settings, swingLength: n });
    } else setLengthText(String(settings.swingLength));
  };

  return (
    <Modal open={open} title="Market structure — settings" onClose={onClose} modeless positionKey="structure-settings">
      <div className="strat-settings">
        {TOGGLES.map((t) => (
          <label key={t.key} className="strat-settings-row" title={t.hint}>
            <span>{t.label}</span>
            <input
              type="checkbox"
              checked={settings[t.key]}
              onChange={(e) => setStructureSettings({ ...settings, [t.key]: e.target.checked })}
            />
          </label>
        ))}
        <label
          className="strat-settings-row"
          title="Candles after a high (low) that must stay below (above) it to make it a swing point. LuxAlgo: 50."
        >
          <span>Swing length</span>
          <input
            type="number"
            min={SWING_LENGTH_MIN}
            max={SWING_LENGTH_MAX}
            step={1}
            value={lengthText}
            onChange={(e) => setLengthText(e.target.value)}
            onBlur={commitLength}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitLength();
            }}
          />
        </label>
        <label
          className="strat-settings-row"
          title="Up to 1h: count premarket and after-hours candles too, as TradingView does with extended hours shown. A 1h chart with the structure on then shows those candles as well, unless it also shows the Strat, which needs the regular session. Off: regular session only. 4h always is."
        >
          <span>Extended hours</span>
          <input
            type="checkbox"
            checked={settings.extendedHours}
            onChange={(e) => setStructureSettings({ ...settings, extendedHours: e.target.checked })}
          />
        </label>
        <p className="strat-settings-note">For every chart that shows the structure.</p>
        <div className="strat-settings-actions">
          <button type="button" className="row-action" onClick={() => setStructureSettings(DEFAULT_STRUCTURE_SETTINGS)}>
            Defaults
          </button>
        </div>
      </div>
    </Modal>
  );
}
