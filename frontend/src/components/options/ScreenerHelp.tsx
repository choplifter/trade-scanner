import type { ScreenStrategy } from "../../types/options";
import { Modal } from "../common/Modal";
import { BookRefLine, NATENBERG } from "./bookRefs";

interface ScreenerHelpProps {
  open: boolean;
  onClose: () => void;
  /** The strategy being screened: only its criteria are explained. */
  strategy: ScreenStrategy;
}

const LABELS: Record<ScreenStrategy, string> = {
  cash_secured_put: "Cash-secured put",
  covered_call: "Covered call",
  credit_spread: "Bull put spread",
  iron_condor: "Iron condor",
  debit_spread: "Debit spread",
  long_option: "Long option",
  calendar: "Calendar",
};

/** How to read a screen, in the order the numbers should be read rather
 * than the order they sit in the table. Written against what the screener
 * actually does (app/options/screener.py) and against the traps that have
 * caught real runs here -- an expectancy computed off a mid nobody would
 * fill at, an open interest the feed never reported, a credit that looks
 * fat because the report inside the expiry has not happened yet. Keep this
 * and the criteria in step when one changes. */
export function ScreenerHelp({ open, onClose, strategy }: ScreenerHelpProps) {
  // The same split as the backend's STRATEGY_BIAS and SPREAD_STRATEGIES.
  const sells =
    strategy === "cash_secured_put" ||
    strategy === "covered_call" ||
    strategy === "credit_spread" ||
    strategy === "iron_condor";
  const buys = strategy === "debit_spread" || strategy === "long_option";
  const calendar = strategy === "calendar";
  const winged = strategy === "credit_spread" || strategy === "iron_condor" || strategy === "debit_spread";
  return (
    <Modal
      open={open}
      title={`Screening: ${LABELS[strategy]}`}
      onClose={onClose}
      className="modal-panel-wide"
      modeless
      positionKey="help"
    >
      <div className="options-help">
        <p className="options-help-intro">
          Most runs produce nothing worth placing, and that is the screen working rather than failing. If implied
          volatility is priced fairly, the expectancy of a premium structure is about zero before costs and below it
          after. A run that offers nothing is the normal state; a run that offers something is the exception you were
          looking for. Descriptive, not advice: every number here is a quote or a model value, and the decision is
          yours.
        </p>

        <h3>Getting started</h3>
        <dl>
          <dt>1 · Scan: Watchlist or Universe</dt>
          <dd>
            <strong>Watchlist</strong> screens the symbols on your watchlist (up to 60) — the question "is a name I
            follow worth writing today?". Add symbols in the Watchlist widget. <strong>Universe</strong> screens the whole
            tradable market, narrowed first to the 100 most traded optionable names in the price band — the question
            "is there anything worth writing at all?". Both cost one option chain per symbol.
          </dd>
          <dt>2 · Strategy</dt>
          <dd>What to look for. A credit or debit spread also takes its side (bull put or bear call, bear put or bull call).</dd>
          <dt>3 · Settings</dt>
          <dd>
            Pick a ★ preset to set everything at once, or open the summary line to change the DTE window, the delta
            band, open interest, the wing, the quote limit, the earnings rule, mid or natural pricing and a second
            expiry. The line shows what is set even when folded.
          </dd>
          <dt>4 · Scan</dt>
          <dd>
            The button says what it will do. When the results are in: <em>Filter results</em> narrows the rows by their
            own numbers, <em>All columns</em> shows every column, and the box on the right saves the whole setup as your
            own preset. Click a row for its criteria, ▸ for the same structure at other deltas, <em>Ticket</em> to load it.
          </dd>
        </dl>

        <h3>Read the columns in this order</h3>
        <p className="options-help-intro">
          The table shows the essentials by default: whether it can be filled (worst leg), whether the premium is
          rich (IV/RV, IV rank), whether a report falls before the expiry (Earnings, red with a ⚠ when it does), the
          structure with its maximum profit (for a credit structure: the credit) and loss per contract and its loss : gain (the most it can lose against the most it can
          make — 7 : 1 is seven dollars at risk per dollar of credit), its loss probability and expected value, the
          breakeven-vol margin and the room to the breakeven. <strong>All columns</strong> adds IV and realised vol, the cone, open interest
          and volume and the account risk; every row's criteria (click the row) carry the same
          numbers either way.
        </p>
        <dl>
          <dt>1 · Quote width — can it be filled at all?</dt>
          {winged ? (
            <dd>
              <strong>Where it is:</strong> the <strong>Worst leg</strong> column holds the widest of them all, which
              is the one that decides whether the package fills — sort by it ascending and what can actually be traded
              comes to the top. The individual numbers are the pair of percentages in the{" "}
              {strategy === "iron_condor" ? (
                <>
                  <strong>Put side</strong> and <strong>Call side</strong> columns
                </>
              ) : (
                <>
                  column of the side screened — <strong>{strategy === "debit_spread" ? "Bear put" : "Bull put"}</strong>{" "}
                  or <strong>{strategy === "debit_spread" ? "Bull call" : "Bear call"}</strong>, chosen beside the
                  strategy; a vertical is picked, judged and valued on that side alone
                </>
              )}
              . <code>295/305 · 10w · Δ0.16 · 23/92 % · 19 %</code> reads as: buy 295
              against the short 305, ten wide, the short at 0.16 delta, crossing the short's quote costs 23 % of its mid
              and crossing the wing's costs 92 %, and 19 % of the width comes back as credit. Either percentage turns red
              past the <strong>Quote ≤</strong> limit you set above the table.
              <br />
              This decides whether the rest of the row means anything. Credit, expectancy and risk-reward are computed
              from <em>mid</em> prices, so on a leg quoted 0.21 / 1.31 the mid is a number no one is offering. A row that
              fails it is not a worse opportunity than one that passes — it is an opportunity whose numbers are fiction.
              Read nothing else until this passes. Watch the second number especially: the wing sits furthest out of the
              money and is routinely the wider of the two, and it is the leg that stops a package filling at the mid.
            </dd>
          ) : (
            <dd>
              <strong>Where it is:</strong> the <strong>Worst leg</strong> column, with the leg's own percentage in the{" "}
              <strong>{strategy === "covered_call" ? "Call side" : "Put side"}</strong> column: what crossing its quote
              costs against its mid, red past the <strong>Quote ≤</strong> limit you set above the table.
              <br />
              This decides whether the rest of the row means anything. Every other number is computed from the{" "}
              <em>mid</em>, so on a leg quoted 0.21 / 1.31 the mid is a price no one is offering. Read nothing else until
              this passes.
            </dd>
          )}
          {sells && (
            <>
              <dt>2 · IV / RV — is the premium actually expensive?</dt>
              <dd>
                Implied volatility against what the underlying has really done over the last twenty sessions. This is the
                only place a durable edge in selling premium can come from: the variance risk premium, implied sitting
                above realised. Above 1.20 counts as rich here. Below 1.00 you are selling something cheap, which is the
                wrong side of the trade whatever the credit looks like.
                <BookRefLine refs={[NATENBERG.historicalVol, NATENBERG.ivAsPredictor]} />
              </dd>
            </>
          )}
          {buys && (
            <>
              <dt>2 · IV / RV — is the premium actually cheap?</dt>
              <dd>
                Implied volatility against what the underlying has really done over the last twenty sessions. Implied
                usually sits above realised — that is what sellers are paid for — so a buyer wants the rare reading where
                it does not: at or under 0.95 passes here. Above it you pay the seller's premium on top of the move.
                <BookRefLine refs={[NATENBERG.historicalVol, NATENBERG.ivAsPredictor]} />
              </dd>
            </>
          )}
          {calendar && (
            <>
              <dt>2 · Front over back — is there a slope to sell?</dt>
              <dd>
                The front expiry's at-the-money IV against the back one's. A calendar sells the front and buys the back,
                so it wants the front priced higher: 1.03 or more passes. IV / RV is reported but not judged — the front
                it is read on is rich by design.
                <BookRefLine refs={[NATENBERG.calendar, NATENBERG.forwardVol]} />
              </dd>
            </>
          )}
          <dt>2b · IV rank — expensive against its own year?</dt>
          <dd>
            Where today&apos;s implied volatility sits between its lowest and highest of the past 52 weeks. A different
            question from IV / RV: a quiet stock can be rich on IV / RV and still cheap against its own year.{" "}
            {sells
              ? "From 60 % it passes this premium-selling screen (green)."
              : calendar
                ? "Up to 30 % passes: a calendar is long vega and gains when implied volatility rises from a low level."
                : "Up to 30 % passes this premium-buying screen."}{" "}
            A symbol with fewer than
            20 recorded sessions has no rank yet and is not judged on it — left out, not failed.
            <BookRefLine refs={[NATENBERG.ivAsPredictor]} />
          </dd>
          <dt>3 · EV — the one number that combines the others</dt>
          <dd>
            Every outcome weighted by its probability, in dollars per contract, integrated over the option market's
            own implied distribution. A structure can pay a large credit, lose rarely, and still be negative here —
            which is exactly what a list sorted by credit or by win rate hides. Carries the same caveat as everything
            else: it is built from mids, so a positive EV on a wide quote is not money.
            <BookRefLine refs={[NATENBERG.impliedDistributions, NATENBERG.goodSpread]} />
          </dd>
          {(winged || sells) && (
            <>
              <dt>3b · BE vol — the margin for error</dt>
              <dd>
                The at-the-money volatility at which the model values the structure at its mid{" "}
                {buys ? "debit" : "credit"}, and in brackets its distance from the volatility expected over the
                expiry's life: the 20-session reading blended toward the past year's, the more so the longer the
                expiry (volatility reverts to its own level).{" "}
                {buys
                  ? "A debit has an edge while the stock moves more than the breakeven: the bracket is how far its movement may come out below the forecast before the price stops paying for it."
                  : "A credit has an edge while the stock moves less than the breakeven: the bracket is how far its movement may come out above the forecast before the credit stops paying for it."}{" "}
                Green while the forecast is on your side. Built from mids, so the fill you actually get moves the
                breakeven against you.
                <BookRefLine refs={[NATENBERG.marginForError, NATENBERG.volForecasting]} />
              </dd>
            </>
          )}
          <dt>4 · R/R and Loss prob — the shape, not the verdict</dt>
          <dd>
            Risk against reward, and the share of the distribution — the one the chain's strikes price, skew included — under which the structure is not ahead once
            every leg is filled at the natural instead of the mid — so a structure that ends a few cents up but
            not by what crossing the quotes cost counts as a loss here, as in the Optimizer and the ticket. Read
            them together or not at all: 29 : 1 at a 4 % chance of loss is a worse proposition than 3 : 1 at 25 %. Neither
            says anything on its own, which is why EV exists.
            <BookRefLine refs={[NATENBERG.probability, NATENBERG.impliedDistributions]} />
          </dd>
          <dt>5 · Earnings</dt>
          {sells ? (
            <dd>
              A report inside the expiry is why the premium is fat, and it collapses with the report. Early policy lets
              one through in the first third of the position's life — the volatility drops while the strikes are still
              far away and weeks of decay follow. Avoid takes an expiry that ends before the report, and leaves a symbol out (listed under the table) when every expiry in the window holds it. If a row is rich on IV/RV and holds a
              report, you are being paid for the event, not for the premium.
              <BookRefLine refs={[NATENBERG.gaps]} />
            </dd>
          ) : (
            <dd>
              Avoid by default: the expiry is one that ends before the report, and a symbol whose every expiry in the window holds it is left out. Bought before a print, the structure pays for
              the event in its implied volatility and then watches that volatility collapse once the news is out.
              <BookRefLine refs={[NATENBERG.gaps]} />
            </dd>
          )}
        </dl>

        {(winged || sells) && (
          <>
            <h3>More than one structure per symbol</h3>
            <dl>
              <dt>▸ n — the other candidates</dt>
              <dd>
                Each row is one structure at the delta band above. The button beside Ticket unfolds the same structure
                at 10, 16 and 25 delta on the same expiry, valued the same way — what Barchart lists as separate rows,
                kept under the symbol. <strong>+1 expiry</strong> adds them on a second expiry in the window, at the
                cost of one more chain per symbol.
              </dd>
              <dt>Mid · Natural</dt>
              <dd>
                What credit, expected value and the extremes are priced at: the mids, or the natural — every leg at
                its bid or ask, which is Barchart's convention and the honest number for a limit meant to fill at
                once. The chance of profit is net of crossing the quotes either way. The candidate table shows both
                credits.
              </dd>
              <dt>To BE</dt>
              <dd>
                How far the nearest breakeven sits from the price: in percent, and in standard deviations to expiry
                at the at-the-money IV — 1σ is about where a 16-delta strike sits. Sorts by the sigmas.
                <BookRefLine refs={[NATENBERG.volatilityAsStdDev]} />
              </dd>
            </dl>
          </>
        )}

        <h3>Presets</h3>
        <dl>
          <dt>Preset · Save current as…</dt>
          <dd>
            Every screen setting — strategy and side, DTE, delta band, open interest, wing, quote limit, earnings,
            mid or natural, +1 expiry — and every result filter, under a name. The menu offers the presets of the
            strategy on screen only (for a vertical, of its side). Choosing one sets them all; the screen button runs it. Saved presets follow your login. ★ marks the built-in ones.
          </dd>
          <dt>★ Bot gems · 30–45 DTE</dt>
          <dd>
            Bull put spreads 30–45 days out with the short at 12–20 delta, where theta pays well and gamma is still
            mild; priced at the natural; no earnings inside the expiry; quotes within 10 %, open interest 5,000+.
            Kept only where the premium is rich against the stock's own movement (IV/RV 1.2+) and the breakeven vol
            sits 3+ points over the forecast — the measured edge — with loss probability up to 25 %, loss : gain up
            to 10 (a cap on far-out credits worth a rounding error; a 16-delta spread runs 6–9 : 1) and the breakeven
            at least 0.9σ away. EV is left open on purpose: under the market's own odds a fairly priced spread is
            worth about zero by construction, so an EV ≥ 0 limit would keep almost nothing. In earnings season expect
            few or no rows: on 9 October 50 of 60 bull-put rows held a report before expiry, and every row with a
            margin worth having was one of them — the rich premium was the coming report, which this preset declines
            to sell. The line above the table says which limit removed what.
            <BookRefLine refs={[NATENBERG.marginForError, NATENBERG.volForecasting]} />
          </dd>
          <dt>★ Bot gems · 30–45 DTE · early earnings</dt>
          <dd>
            The same, with a report allowed in the first third of the position's life: the volatility it props up
            collapses within days, and weeks of decay follow. A later report is taken out (Earnings ok). Because this
            sells the print too, the strikes sit further out — 10–16 delta, the breakeven 1.1σ+ away — and the margin
            asked for is larger, 5+ points with IV/RV 1.3+: the forecast is read off ordinary days and knows nothing of
            the report's jump, so part of any margin here is that jump. The riskier trade; size it as one.
            <BookRefLine refs={[NATENBERG.gaps]} />
          </dd>
          <dt>★ 0DTE bull put</dt>
          <dd>
            Bull put spreads expiring today, on a watchlist of names with daily expiries (SPY, QQQ, IWM). Far out —
            8–16 delta, the breakeven 1.1σ+ of the hours left away — because gamma peaks on expiry day; the wing
            shrinks with the time left. Under about 12 delta the natural credit is a few cents and loss : gain runs
            19–24, so the band reaches 16 for anything to pass. Loss probability up to 12 %, loss : gain up to 15, margin 2+; IV/RV is left
            open, since for a same-day expiry it is read on the 30–60 day IV. The note lists what the screen cannot:
            enter after 10:00 ET, skip FOMC and CPI days, prefer positive dealer gamma, close before Alpaca's 15:30 /
            15:45 ET liquidation.
          </dd>
          <dt>★ 0DTE bear call</dt>
          <dd>
            The 0DTE bull put's mirror on the calls, on a watchlist of SPY, QQQ, IWM. An index's calls carry little
            skew premium, so the short sits a little nearer — 8–15 delta, the breakeven 1.0σ+ of the hours left away —
            to bring a credit worth having. Loss probability up to 15 %, loss : gain up to 15, margin 2+, IV/RV open.
            The upward drift and squeezes work against it: a day that is not trending up, under the call wall, positive
            dealer gamma; out before Alpaca's 15:30 / 15:45 ET liquidation.
          </dd>
          <dt>★ 0DTE iron condor</dt>
          <dd>
            The same day's expiry on both sides, on a watchlist of SPY, QQQ, IWM: shorts at 5–12 delta, the nearer
            breakeven 1.0σ+ of the hours left away. Two credits on one width at risk, so loss : gain up to 12 and loss
            probability up to 20 % (both tails); margin 2+, IV/RV open. The calls bring little on an index — the skew
            sits in the puts. A bet on a quiet afternoon: skip FOMC, CPI and trend days, close a tested side early, and
            out before Alpaca's 15:30 / 15:45 ET liquidation.
          </dd>
          <dt>★ ETF condor</dt>
          <dd>
            Iron condors on quiet index and sector ETFs — run it on a watchlist of them, since the universe picks mostly
            single stocks. At 13–25 % implied volatility a short at 12–20 delta brings too little against the width
            (an 11 October scan of ETFs read loss : gain from 11 to 60 : 1 for bull puts), so the shorts sit at 15–25 delta
            and the bars fit a calm market: loss probability up to 40 %, loss : gain up to 6, the nearer breakeven
            0.7σ+ away, margin 2+, IV/RV 1.1+.
          </dd>
          <dt>★ Bear call · Iron condor · Cash-secured put · Covered call · Bull call (cheap vol)</dt>
          <dd>
            The same reasoning for each visible strategy, the bars fitted to its shape. Bear call: the bull put's mirror,
            where the margin is rarer (calls carry less skew) and the upward drift works against it. Iron condor: twice
            the credit on one width at risk — loss : gain up to 6, loss probability up to 38 %, the nearer breakeven
            0.8σ+ away. Cash-secured put: 15–25 delta, only on stock you would hold; loss : gain left open. Covered call:
            a little looser (IV/RV 1.1+, margin 2+), the shares being held anyway. Bull call: the buyer's side — the
            margin reads the other way (the forecast over the breakeven vol), loss : gain up to 1.5. Each note in the
            preset menu says why.
          </dd>
          {strategy === "debit_spread" && (
            <>
              <dt>★ Bear put (cheap vol) · Bear put breakdown · Bear put hedge</dt>
              <dd>
                The bear put side of the debit spread, three ways. Cheap vol, 30–45 DTE: the bull call's mirror — long
                at 35–50 delta, the forecast 3+ points over the breakeven vol, loss : gain up to 1.5; cheap put vol is
                rarer than cheap call vol, since puts carry the skew. Breakdown, 14–21 DTE: a fall already under way
                (a broken support, negative dealer gamma) — long at 40–55 delta, loss : gain up to 1.2, margin 2+.
                Hedge, 45–60 DTE on SPY, QQQ, IWM: cover for a long book — long at 25–35 delta, loss : gain up to 0.5
                (at most a third of the width paid), margin 0+ so the cover is not bought dear. In each, the skew makes
                the put sold below the rich leg, which is what keeps the debit down.
              </dd>
            </>
          )}
        </dl>

        <h3>Show only</h3>
        <dl>
          <dt>Loss ≤ · Profit ≥ · Max loss ≤ · Loss : Gain ≤ · EV ≥ · To BE ≥ · BE margin ≥ · IV/RV ≥ · Earnings ok</dt>
          <dd>
            Limits on each structure's own numbers, applied at once to the rows on screen — a stored run included —
            and to the candidates under a row. Blank means no limit; a row that does not carry the number fails the
            limit rather than slipping through. A sensible start for premium selling: Loss ≤ 20 %, Loss : Gain ≤ 6,
            To BE ≥ 1σ — then EV ≥ 0 to see whether anything is worth it under the market's own odds. The line above
            the table says how many rows the limits keep.
          </dd>
        </dl>

        <h3>When nothing passes, these are the levers</h3>
        <dl>
          {winged && (
            <>
              <dt>Wing</dt>
              <dd>
                The width of the bought wing, in points, and the whole risk of the vertical. A one-point wing on a
                78-dollar ETF is 22.50 of maximum profit against 78 of risk, where eight legs of commission decide the
                sign; widening it raises both the credit and the risk and usually moves the expectancy. Blank aims at 3 %
                of spot. Worth trying two or three widths on the same symbol — the same chain can be a trade at one and
                not at another.
              </dd>
            </>
          )}
          <dt>Δ (short delta)</dt>
          <dd>
            How far out the short strikes sit. Nearer the money brings more credit and a higher chance of being
            touched; further out is the opposite, and past a point the strikes stop being quoted at all, which shows
            up as the quote-width criterion failing rather than as a worse price.
            <BookRefLine refs={[NATENBERG.delta]} />
          </dd>
          <dt>DTE</dt>
          <dd>
            The window the expiry is picked from. The screen prefers the monthly expiry inside it — the primary
            series, where open interest accumulates and quotes are tightest. A window with no monthly in it falls back
            to whatever is listed, which is usually a weekly and usually thinner.
            <BookRefLine refs={[NATENBERG.scalingForTime]} />
          </dd>
          <dt>Universe / Watchlist</dt>
          <dd>
            Watchlist answers "is this name I follow worth it today". Universe answers "is there anything worth it at
            all", over the hundred most liquid optionable names. For the question you are usually asking, Universe
            is the honest one; Watchlist is for when you already have a name in mind.
          </dd>
        </dl>

        <h3>What the dashes mean</h3>
        <dl>
          <dt>OI reads "—"</dt>
          <dd>
            Open interest was not reported for that expiry at all. It is not zero: the data feed leaves the field
            unset for stretches of the session. The criterion then says nothing instead of failing every row, and the
            column you would normally use to tell a real wall from three contracts is simply unavailable. Contract
            volume beside it still works and is the fallback.
          </dd>
          {winged && (
            <>
              <dt>EV, R/R or the spreads read "—"</dt>
              <dd>
                No structure could be built. Usually the wing: no listed strike far enough out, quoted on both sides, for
                the width being asked. Widening the wing or moving the delta band sometimes finds one; often the chain
                genuinely has nothing there.
              </dd>
            </>
          )}
        </dl>

        <h3>Before placing anything</h3>
        <p>
          Take the row to the Chain tab and price it as a real ticket. The preview uses live bid and ask, the
          account's level and limits, and warns where a market is too wide for a mid limit to fill — the screen's
          credit is an estimate, the preview's is what you would send. If the limit you would actually get is well
          inside the screen's credit, the expectancy that made the row interesting was never there.
        </p>
      </div>
    </Modal>
  );
}
