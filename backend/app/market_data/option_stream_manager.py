"""Live option-contract data for the premium chart: the OptionDataStream's
trades and quotes, fanned out over the same chart:{symbol} topic the stock
stream uses, in the same message shapes -- so the chart's forming-candle
logic serves both.

Mirrors app.market_data.stream_manager.StreamManager (ref-counted
subscriptions, a lazily started stream, batched trade flushes) but is its
own class rather than a subclass: options carry no VWAP, no closed-bar
stream (the chart's REST poll supplies those) and different trade
condition codes, so the parts that would be shared are the few lines that
aren't the interesting ones.

The option chain rides the same stream with quotes only: a socket names the
contracts it has on screen (watch_quotes) and gets their newest bid/ask in
one message per window. A contract's quotes are subscribed once however
many charts and chains want them, since the SDK keeps one handler per
symbol and an unsubscribe by one would silence the others.
"""

import asyncio
import logging

from app.alpaca.client import AlpacaClients
from app.ws.connection_manager import ConnectionManager

logger = logging.getLogger(__name__)

# Same cadence as the stock stream's trade batches: four updates a second
# is TradingView-like motion on the forming candle.
TRADE_FLUSH_INTERVAL_SECONDS = 0.25
# Quotes update far more often than trades on an active contract; one
# bid/ask per symbol per window is plenty for a header readout.
QUOTE_FLUSH_INTERVAL_SECONDS = 0.5
# One chain's visible strikes and a ticket's legs, with room to scroll. A
# socket asking for more is cut off here, so one tab cannot use up the cap.
MAX_WATCHED_PER_SOCKET = 200


class OptionStreamManager:
    def __init__(self, clients: AlpacaClients, manager: ConnectionManager, max_symbols: int, max_chain_quotes: int = 400):
        self.clients = clients
        self.manager = manager
        self.max_symbols = max_symbols
        self._ref_counts: dict[str, int] = {}
        self._pending_trades: dict[str, dict] = {}
        self._flush_tasks: dict[str, asyncio.Task] = {}
        self._pending_quotes: dict[str, dict] = {}
        self._quote_tasks: dict[str, asyncio.Task] = {}
        self.max_chain_quotes = max_chain_quotes
        # How many charts and chains want a contract's quotes.
        self._quote_refs: dict[str, int] = {}
        # Per socket, the contracts its chain shows, and the reverse.
        self._watched: dict[object, set[str]] = {}
        self._watchers: dict[str, set[object]] = {}
        self._chain_quotes: dict[str, dict] = {}
        self._chain_task: asyncio.Task | None = None
        # The SDK calls run in threads; in order, or an unsubscribe could
        # overtake the subscribe that follows it.
        self._quote_lock = asyncio.Lock()

    async def _add_quotes(self, symbols: list[str]) -> None:
        """One more taker for each; only the first subscribes."""
        async with self._quote_lock:
            fresh = [s for s in symbols if not self._quote_refs.get(s)]
            for symbol in symbols:
                self._quote_refs[symbol] = self._quote_refs.get(symbol, 0) + 1
            if fresh:
                self.clients.start_option_stream()
                try:
                    await asyncio.to_thread(self.clients.option_stream.subscribe_quotes, self._on_quote, *fresh)
                except Exception:
                    # Mid-reconnect. The SDK has noted the symbols and asks
                    # for them again once it is back.
                    logger.warning("Option quotes subscribe failed for %d contracts", len(fresh), exc_info=True)

    async def _drop_quotes(self, symbols: list[str]) -> None:
        async with self._quote_lock:
            gone = []
            for symbol in symbols:
                left = self._quote_refs.get(symbol, 0) - 1
                if left > 0:
                    self._quote_refs[symbol] = left
                elif self._quote_refs.pop(symbol, None) is not None:
                    gone.append(symbol)
            if gone:
                try:
                    await asyncio.to_thread(self.clients.option_stream.unsubscribe_quotes, *gone)
                except Exception:
                    logger.warning("Option quotes unsubscribe failed for %d contracts", len(gone), exc_info=True)

    async def watch_quotes(self, websocket, symbols: list[str]) -> list[str]:
        """Make `symbols` the whole set this socket's chain wants, replacing
        the one before; an empty list ends it. Returns what is streamed --
        fewer than asked for once a cap is reached, in the order asked."""
        held = self._watched.get(websocket, set())
        wanted: list[str] = []
        room = self.max_chain_quotes - len(self._watchers)
        for symbol in dict.fromkeys(s.upper() for s in symbols):
            if len(wanted) >= MAX_WATCHED_PER_SOCKET:
                break
            if symbol not in self._watchers:
                if room <= 0:
                    continue
                room -= 1
            wanted.append(symbol)
        added = [s for s in wanted if s not in held]
        dropped = [s for s in held if s not in set(wanted)]
        if wanted:
            self._watched[websocket] = set(wanted)
        else:
            self._watched.pop(websocket, None)
        for symbol in added:
            self._watchers.setdefault(symbol, set()).add(websocket)
        for symbol in dropped:
            takers = self._watchers.get(symbol)
            if takers is not None:
                takers.discard(websocket)
                if not takers:
                    del self._watchers[symbol]
                    self._chain_quotes.pop(symbol, None)
        if added:
            await self._add_quotes(added)
        if dropped:
            await self._drop_quotes(dropped)
        return wanted

    async def subscribe(self, symbol: str) -> None:
        symbol = symbol.upper()
        count = self._ref_counts.get(symbol, 0)
        if count > 0:
            self._ref_counts[symbol] = count + 1
            return
        if len(self._ref_counts) >= self.max_symbols:
            raise ValueError(
                f"Live contract cap reached ({self.max_symbols}). Close another premium chart first."
            )
        self.clients.start_option_stream()
        self._ref_counts[symbol] = 1
        # to_thread for the same reason as StreamManager.subscribe: the SDK's
        # subscribe_* block on a future scheduled onto this very loop.
        await asyncio.to_thread(self.clients.option_stream.subscribe_trades, self._on_trade, symbol)
        await self._add_quotes([symbol])
        logger.info("Subscribed live option trades and quotes for %s", symbol)

    async def unsubscribe(self, symbol: str) -> None:
        symbol = symbol.upper()
        count = self._ref_counts.get(symbol, 0)
        if count <= 1:
            if symbol not in self._ref_counts:
                return
            self._ref_counts.pop(symbol, None)
            await asyncio.to_thread(self.clients.option_stream.unsubscribe_trades, symbol)
            await self._drop_quotes([symbol])
            self._pending_trades.pop(symbol, None)
            self._pending_quotes.pop(symbol, None)
            for tasks in (self._flush_tasks, self._quote_tasks):
                task = tasks.pop(symbol, None)
                if task is not None:
                    task.cancel()
            logger.info("Unsubscribed live option trades and quotes for %s", symbol)
        else:
            self._ref_counts[symbol] = count - 1

    async def _on_trade(self, trade) -> None:
        """Fold one print into the contract's pending batch. Every print
        shapes the candle: OPRA's condition codes do not carry the SIP's
        "excluded from OHLC" semantics, and Alpaca's option bars count all
        of them."""
        pending = self._pending_trades.get(trade.symbol)
        price = float(trade.price)
        if pending is None:
            pending = {"o": price, "h": price, "l": price, "c": price, "v": 0.0, "t": None}
            self._pending_trades[trade.symbol] = pending
        pending["v"] += float(trade.size)
        pending["h"] = max(pending["h"], price)
        pending["l"] = min(pending["l"], price)
        pending["c"] = price
        pending["t"] = trade.timestamp.replace(second=0, microsecond=0)
        if trade.symbol not in self._flush_tasks:
            self._flush_tasks[trade.symbol] = asyncio.create_task(self._flush_trades(trade.symbol))

    async def _flush_trades(self, symbol: str) -> None:
        try:
            await asyncio.sleep(TRADE_FLUSH_INTERVAL_SECONDS)
        finally:
            self._flush_tasks.pop(symbol, None)
        pending = self._pending_trades.pop(symbol, None)
        if pending is None or pending["t"] is None:
            return
        await self.manager.broadcast(
            f"chart:{symbol}",
            {
                "type": "trade",
                "symbol": symbol,
                "t": pending["t"].isoformat(),
                "o": pending["o"],
                "h": pending["h"],
                "l": pending["l"],
                "c": pending["c"],
                "v": pending["v"],
            },
        )

    async def _on_quote(self, quote) -> None:
        """Keep only the newest quote per window; the flush sends it."""
        message = {
            "t": quote.timestamp.isoformat(),
            "bid": float(quote.bid_price) if quote.bid_price is not None else None,
            "ask": float(quote.ask_price) if quote.ask_price is not None else None,
            "bid_size": float(quote.bid_size) if quote.bid_size is not None else None,
            "ask_size": float(quote.ask_size) if quote.ask_size is not None else None,
        }
        if quote.symbol in self._watchers:
            self._chain_quotes[quote.symbol] = message
            if self._chain_task is None:
                self._chain_task = asyncio.create_task(self._flush_chain_quotes())
            if quote.symbol not in self._ref_counts:
                return  # no chart on it
        self._pending_quotes[quote.symbol] = message
        if quote.symbol not in self._quote_tasks:
            self._quote_tasks[quote.symbol] = asyncio.create_task(self._flush_quote(quote.symbol))

    async def _flush_quote(self, symbol: str) -> None:
        try:
            await asyncio.sleep(QUOTE_FLUSH_INTERVAL_SECONDS)
        finally:
            self._quote_tasks.pop(symbol, None)
        pending = self._pending_quotes.pop(symbol, None)
        if pending is None:
            return
        await self.manager.broadcast(f"chart:{symbol}", {"type": "quote", "symbol": symbol, **pending})

    async def _flush_chain_quotes(self) -> None:
        """Everything that moved in the window, one message per socket with
        only its own contracts."""
        try:
            await asyncio.sleep(QUOTE_FLUSH_INTERVAL_SECONDS)
        finally:
            self._chain_task = None
        moved, self._chain_quotes = self._chain_quotes, {}
        per_socket: dict[object, dict[str, list]] = {}
        for symbol, q in moved.items():
            for websocket in self._watchers.get(symbol, ()):
                per_socket.setdefault(websocket, {})[symbol] = [q["bid"], q["ask"], q["t"]]
        for websocket, quotes in per_socket.items():
            try:
                await websocket.send_json({"type": "chain_quotes", "quotes": quotes})
            except Exception:
                # A socket on its way out; chart_ws clears its set.
                logger.debug("Chain quotes not delivered", exc_info=True)
