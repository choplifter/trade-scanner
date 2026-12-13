import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from "lightweight-charts";

import { barsBetween, buildProfile, etDateKey, rowMid, type Profile, type ProfileBar } from "../../utils/volumeProfile";
import { DEFAULT_VOLUME_PROFILE, type VolumeProfileSettings } from "../../utils/volumeProfileSettings";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** TradingView's volume profile colours: the value area blue, the rest
 * grey, the POC red. Translucent, as the profile sits behind the candles. */
const VALUE_AREA_FILL = "rgba(41, 98, 255, 0.30)";
const OUTSIDE_FILL = "rgba(120, 123, 134, 0.22)";
const POC_COLOR = "#F23645";

export interface ProfileInput {
  /** The chart's candle times (unix seconds); a candle's index is its logical index. */
  chartTimes: number[];
  /** Which candles a session's profile spans (the regular session only, when asked). */
  chartIncluded: boolean[];
  /** The bars the volume is read from, sorted by time: minute bars where the
   * chart has them, else its own candles; already cut to the session asked. */
  source: ProfileBar[];
  /** Session profiles need a time of day; daily and up draw the visible range. */
  sessionCapable: boolean;
  settings: VolumeProfileSettings;
}

interface SessionProfile {
  first: number;
  last: number;
  profile: Profile;
}

const EMPTY: ProfileInput = {
  chartTimes: [],
  chartIncluded: [],
  source: [],
  sessionCapable: false,
  settings: DEFAULT_VOLUME_PROFILE,
};

/**
 * The volume profile on the price series: one per session, drawn from the
 * session's first candle rightwards, or one for the candles on screen at
 * the right edge (TradingView's Session / Visible Range Volume Profile).
 * Drawn under the candles.
 */
export class VolumeProfilePrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;

  private input: ProfileInput = EMPTY;
  private sessions: SessionProfile[] = [];
  private visibleKey = "";
  private visibleProfile: Profile | null = null;

  private readonly paneView: IPrimitivePaneView = {
    zOrder: (): PrimitivePaneViewZOrder => "bottom",
    renderer: () => ({ draw: (target: Target) => this.draw(target) }),
  };

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdate = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }

  setData(input: ProfileInput | null) {
    this.input = input ?? EMPTY;
    this.visibleKey = "";
    this.sessions = this.useSessions() ? sessionProfiles(this.input) : [];
    this.requestUpdate?.();
  }

  paneViews() {
    return [this.paneView];
  }

  private useSessions(): boolean {
    return this.input.settings.on && this.input.settings.mode === "session" && this.input.sessionCapable;
  }

  /** The profile of the candles on screen, kept until the view or the data changes. */
  private profileOnScreen(from: number, to: number): Profile | null {
    const { chartTimes, source, settings } = this.input;
    const key = `${from}:${to}:${source.length}:${source[source.length - 1]?.v ?? 0}`;
    if (key !== this.visibleKey) {
      const end = to + 1 < chartTimes.length ? chartTimes[to + 1] : Infinity;
      this.visibleProfile = buildProfile(barsBetween(source, chartTimes[from], end), settings.rows, settings.valueArea);
      this.visibleKey = key;
    }
    return this.visibleProfile;
  }

  private draw(target: Target) {
    const { chart, series } = this;
    const { settings, chartTimes } = this.input;
    if (!chart || !series || !settings.on || chartTimes.length === 0) return;
    const timeScale = chart.timeScale();
    const range = timeScale.getVisibleLogicalRange();
    if (!range) return;
    const spacing = timeScale.options().barSpacing;
    const n = chartTimes.length;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      const drawProfile = (profile: Profile, left: number, span: number, fromRight: boolean) => {
        const maxRow = Math.max(...profile.rows);
        if (!(maxRow > 0)) return;
        const maxWidth = (span * settings.width) / 100;
        for (let r = 0; r < profile.rows.length; r++) {
          const yTop = series.priceToCoordinate(profile.low + (r + 1) * profile.rowHeight);
          const yBottom = series.priceToCoordinate(profile.low + r * profile.rowHeight);
          if (yTop == null || yBottom == null) continue;
          const height = yBottom - yTop;
          const w = (profile.rows[r] / maxRow) * maxWidth;
          if (w < 0.5) continue;
          ctx.fillStyle = r === profile.poc ? "rgba(242, 54, 69, 0.45)" : r >= profile.vaLow && r <= profile.vaHigh ? VALUE_AREA_FILL : OUTSIDE_FILL;
          // A hair between rows once they are tall enough to show one.
          const gap = height > 4 ? 1 : 0;
          const x = fromRight ? left + span - w : left;
          ctx.fillRect(x, yTop + gap / 2, w, Math.max(0.5, height - gap));
        }
        const yPoc = series.priceToCoordinate(rowMid(profile, profile.poc));
        if (yPoc != null) {
          ctx.strokeStyle = POC_COLOR;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(left, Math.round(yPoc) + 0.5);
          ctx.lineTo(left + span, Math.round(yPoc) + 0.5);
          ctx.stroke();
        }
      };

      if (this.useSessions()) {
        for (const s of this.sessions) {
          if (s.last < range.from || s.first > range.to) continue;
          const x0 = timeScale.logicalToCoordinate(s.first as Logical);
          const x1 = timeScale.logicalToCoordinate(s.last as Logical);
          if (x0 == null || x1 == null) continue;
          drawProfile(s.profile, x0 - spacing / 2, x1 - x0 + spacing, false);
        }
      } else {
        const from = Math.max(0, Math.ceil(range.from));
        const to = Math.min(n - 1, Math.floor(range.to));
        if (from <= to) {
          const profile = this.profileOnScreen(from, to);
          if (profile) drawProfile(profile, 0, mediaSize.width, true);
        }
      }
      ctx.restore();
    });
  }
}

/** One profile per ET date: the source bars of that date, spanning the
 * chart candles of that date that the session includes. */
export function sessionProfiles(input: ProfileInput): SessionProfile[] {
  const { chartTimes, chartIncluded, source, settings } = input;
  // ET offsets are whole hours, so a date is the same for a whole UTC
  // hour: one Intl call per hour rather than per minute bar.
  const hourKeys = new Map<number, string>();
  const dateOf = (t: number) => {
    const hour = Math.floor(t / 3600);
    let key = hourKeys.get(hour);
    if (key === undefined) {
      key = etDateKey(hour * 3600);
      hourKeys.set(hour, key);
    }
    return key;
  };
  const spans = new Map<string, { first: number; last: number }>();
  chartTimes.forEach((t, i) => {
    if (!chartIncluded[i]) return;
    const key = dateOf(t);
    const span = spans.get(key);
    if (span) span.last = i;
    else spans.set(key, { first: i, last: i });
  });
  const byDate = new Map<string, ProfileBar[]>();
  for (const b of source) {
    const key = dateOf(b.t);
    const list = byDate.get(key);
    if (list) list.push(b);
    else byDate.set(key, [b]);
  }
  const out: SessionProfile[] = [];
  for (const [key, span] of spans) {
    const profile = buildProfile(byDate.get(key) ?? [], settings.rows, settings.valueArea);
    if (profile) out.push({ ...span, profile });
  }
  return out;
}
