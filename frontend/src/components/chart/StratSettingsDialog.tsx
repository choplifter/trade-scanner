import { useEffect, useState } from "react";

import { Modal } from "../common/Modal";
import {
  DEFAULT_STRAT_SETTINGS,
  PIVOT_LENGTH_MAX,
  PIVOT_LENGTH_MIN,
  setStratSettings,
  useStratSettings,
  type StratSettings,
} from "../../utils/stratSettings";

interface Props {
  open: boolean;
  onClose: () => void;
}

type Toggle = "numbers" | "combos" | "setups" | "twoTwos" | "colorCandles" | "outlineThrees";

const TOGGLES: { key: Toggle; label: string; hint: string; under?: Toggle }[] = [
  { key: "colorCandles", label: "Colour candles", hint: "A 2 coloured whole, up or down; a 1 only its wick, by its close." },
  { key: "outlineThrees", label: "Outline 3s", hint: "A 3's range, high to low, framed in the colour of its close." },
  { key: "numbers", label: "Numbers", hint: "1 / 2 / 3 under a candle that closed up, over one that closed down." },
  { key: "combos", label: "Pivot combos", hint: "At each pivot low / high the numbers of it and its neighbours, e.g. |-2|3|2|." },
  {
    key: "setups",
    label: "Setups",
    hint: "The setup a candle completes, e.g. 3-1-2D, on that candle: under it if bullish, over it if bearish. Not part of LuxAlgo's script, so off in Defaults.",
  },
  {
    key: "twoTwos",
    label: "… with 2-2 reversals",
    hint: "Also the two-candle 2D-2U / 2U-2D, the most frequent setup and so the busiest labels.",
    under: "setups",
  },
];

/**
 * The inputs of "The Strat [LuxAlgo]" for every chart's Strat. Each change
 * is drawn at once, as TradingView's settings dialog does; Defaults puts
 * back LuxAlgo's own values.
 */
export function StratSettingsDialog({ open, onClose }: Props) {
  const settings = useStratSettings();
  // The length as typed: a half-typed "1" on the way to "14" must not
  // recompute the pivots, nor may an empty field.
  const [lengthText, setLengthText] = useState(String(settings.pivotLength));
  useEffect(() => setLengthText(String(settings.pivotLength)), [settings.pivotLength, open]);

  const update = (patch: Partial<StratSettings>) => setStratSettings({ ...settings, ...patch });

  const commitLength = () => {
    const n = Number(lengthText);
    if (Number.isInteger(n) && n >= PIVOT_LENGTH_MIN && n <= PIVOT_LENGTH_MAX) update({ pivotLength: n });
    else setLengthText(String(settings.pivotLength));
  };

  return (
    <Modal open={open} title="The Strat — settings" onClose={onClose} modeless positionKey="strat-settings">
      <div className="strat-settings">
        <label className="strat-settings-row" title="Candles on each side a pivot low must be lower than (a high higher than). LuxAlgo: 14.">
          <span>Pivot length</span>
          <input
            type="number"
            min={PIVOT_LENGTH_MIN}
            max={PIVOT_LENGTH_MAX}
            step={1}
            value={lengthText}
            onChange={(e) => setLengthText(e.target.value)}
            onBlur={commitLength}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitLength();
            }}
          />
        </label>
        {TOGGLES.map((t) => (
          <label key={t.key} className={`strat-settings-row${t.under ? " strat-settings-sub" : ""}`} title={t.hint}>
            <span>{t.label}</span>
            <input
              type="checkbox"
              checked={settings[t.key]}
              disabled={t.under ? !settings[t.under] : false}
              onChange={(e) => update({ [t.key]: e.target.checked })}
            />
          </label>
        ))}
        <label className="strat-settings-row">
          <span>Up colour</span>
          <input type="color" value={settings.upColor} onChange={(e) => update({ upColor: e.target.value })} />
        </label>
        <label className="strat-settings-row">
          <span>Down colour</span>
          <input type="color" value={settings.downColor} onChange={(e) => update({ downColor: e.target.value })} />
        </label>
        <p className="strat-settings-note">
          For every chart. Intraday charts count the regular session only.
        </p>
        <div className="strat-settings-actions">
          <button type="button" className="row-action" onClick={() => setStratSettings(DEFAULT_STRAT_SETTINGS)}>
            Defaults
          </button>
        </div>
      </div>
    </Modal>
  );
}
