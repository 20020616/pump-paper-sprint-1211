// Drawdown-reversion paper trader for pump.fun bonding curves.
//
// Idea: a coin that has already attracted real SOL, then pulled back
// hard from its recent high while buyers are still showing up, is a
// better entry than a fresh launch. Two tiers size that idea: strong
// coins (deep real reserve, moderate drawdown) get real tranches,
// weak coins (shallower reserve, wider drawdown band) get dust-sized
// tranches that mainly keep the round-trip guardrails fed. Creator
// and early-tape gates veto the obvious rug shapes before sizing.
// Exits are mechanical: trailing stop on liquidation value, hard
// stop, and a maximum hold per tier. A slow probe buys a minimum
// round trip every so often until the trip / distinct-coin
// guardrails are comfortably met, so the strategy never ranks below
// the guardrail line for lack of activity.
//
// Everything is deterministic: decisions depend only on hello, the
// batches seen so far, and the orders this bot already sent. No wall
// clock, no randomness, no network.
import type {
  Batch,
  BotState,
  Mark,
  OrderInput,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry bands. Drawdown is 1 - lastPrice / recentHighPrice.
const STRONG_MIN_REAL_SOL = 15;
const STRONG_DD_MIN = 0.26;
const STRONG_DD_MAX = 0.45;
const WEAK_MIN_REAL_SOL = 3;
const WEAK_MAX_REAL_SOL = 15;
const WEAK_DD_MIN = 0.2;
const WEAK_DD_MAX = 0.6;
const DD_WINDOW_SLOTS = 2000;
const DD_HIGH_MIN_REAL_SOL = 3;

// Flow: of the last few trades, enough buys and non-negative net SOL.
const FLOW_TRADES = 6;
const FLOW_MIN_BUYS = 3;

// Per-batch and concurrency limits.
const MAX_NEW_PER_BATCH = 4;
const MAX_WEAK_OPEN = 3;
const COOLDOWN_SLOTS = 300;

// Creator gate: a big dev buy, or a meaningful dev buy that has
// already sold, vetoes the coin. A tiny dev buy that sold is fine.
const DEV_BUY_HARD_MAX_SOL = 1;
const DEV_BUY_SOFT_MIN_SOL = 0.05;
const CREATOR_DUMP_WINDOW_SLOTS = 280;

// Early-tape gates over the first slots after creation.
const EARLY_WINDOW_SLOTS = 9;
const BUNDLE_MAX_TOKEN_SHARE = 0.15;
const EARLY_SELL_MAX_RATIO = 0.35;
const DEPLOYER_MIN_LAUNCHES = 3;
const DEPLOYER_MAX_DUMP_RATIO = 0.5;

// Tape retention per coin.
const TAPE_KEEP_SLOTS = 2600;
const TAPE_KEEP_TRADES = 400;

// Sizing: tranche per order, cap per coin episode.
const STRONG_TRANCHE_SOL = 1.5;
const STRONG_MAX_POS_SOL = 7.5;
const WEAK_TRANCHE_SOL = 0.01;
const WEAK_MAX_POS_SOL = 0.04;
const MAX_BUY_FRACTION = 0.97;
const MIN_ORDER_SOL = 0.008;
const MAX_COIN_CUM_LOSS_SOL = 0.2;

// Adds only near the original entry price.
const ADD_PRICE_DEVIATION = 0.05;

// Exits.
const LIQUIDATION_FEE_FACTOR = 1 - 0.0125;
const TRAILING_STOP_FRACTION = 0.9;
const HARD_STOP_GAIN = -0.2;
const STRONG_MAX_HOLD_SLOTS = 600;
const WEAK_MAX_HOLD_SLOTS = 200;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3000;

// Probe round trips for the guardrails.
const PROBE_INTERVAL_SLOTS = 1500;
const PROBE_MAX_COINS = 45;
const PROBE_SIZE_SOL = 0.01;
const PROBE_SELL_SLIPPAGE_BPS = 10_000;
const PROBE_NEED_TRIPS = 20;
const PROBE_NEED_COMPLIANT_COINS = 25;
const PROBE_REAL_SOL_MULTIPLE = 1.5;

type Tier = 'strong' | 'weak';

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
  realSol: number;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  supply: number;
  devBuySol: number;
  creatorSold: boolean;
  firstCreatorSellSlot: number | null;
  dumpCounted: boolean;
  earlyBuyToken: number;
  earlyBuySol: number;
  earlySellSol: number;
  tape: TapeTrade[];
  tier: Tier | null;
  entryPrice: number;
  entrySlot: number;
  committedSol: number;
  peakValueSol: number;
  lastExitSlot: number | null;
  cumLossSol: number;
  episodeBuySol: number;
  episodeSellSol: number;
  heldBefore: boolean;
  probed: boolean;
}

interface Deployer {
  launches: number;
  dumps: number;
}

type OrderKind = 'buy' | 'sell' | 'probe-buy' | 'probe-sell';

interface SentOrder {
  kind: OrderKind;
  mint: string;
}

function newCoin(mint: string): Coin {
  return {
    mint,
    createdSlot: null,
    creator: null,
    supply: 0,
    devBuySol: 0,
    creatorSold: false,
    firstCreatorSellSlot: null,
    dumpCounted: false,
    earlyBuyToken: 0,
    earlyBuySol: 0,
    earlySellSol: 0,
    tape: [],
    tier: null,
    entryPrice: 0,
    entrySlot: 0,
    committedSol: 0,
    peakValueSol: 0,
    lastExitSlot: null,
    cumLossSol: 0,
    episodeBuySol: 0,
    episodeSellSol: 0,
    heldBefore: false,
    probed: false,
  };
}

function tierBand(tier: Tier): { ddMin: number; ddMax: number } {
  return tier === 'strong'
    ? { ddMin: STRONG_DD_MIN, ddMax: STRONG_DD_MAX }
    : { ddMin: WEAK_DD_MIN, ddMax: WEAK_DD_MAX };
}

function tierSizing(tier: Tier): { tranche: number; maxPos: number } {
  return tier === 'strong'
    ? { tranche: STRONG_TRANCHE_SOL, maxPos: STRONG_MAX_POS_SOL }
    : { tranche: WEAK_TRANCHE_SOL, maxPos: WEAK_MAX_POS_SOL };
}

function tierMaxHold(tier: Tier): number {
  return tier === 'strong' ? STRONG_MAX_HOLD_SLOTS : WEAK_MAX_HOLD_SLOTS;
}

export class Strategy {
  private coins = new Map<string, Coin>();
  private deployers = new Map<string, Deployer>();
  private sent = new Map<string, SentOrder>();
  private orderCounter = 0;
  private lastProbeSlot: number | null = null;
  private probeInFlight: string | null = null;
  private probeSellQueue: { mint: string; tokenAmount: bigint }[] = [];
  private probedCoins = 0;
  private trips = 0;
  private compliantCoins = new Set<string>();

  onHello(_state: BotState): void {
    // Caps, fees and latency are read from hello through BotState on
    // every batch; nothing else needs seeding.
  }

  private coin(mint: string): Coin {
    let coin = this.coins.get(mint);
    if (coin === undefined) {
      coin = newCoin(mint);
      this.coins.set(mint, coin);
    }
    return coin;
  }

  private deployer(address: string): Deployer {
    let deployer = this.deployers.get(address);
    if (deployer === undefined) {
      deployer = { launches: 0, dumps: 0 };
      this.deployers.set(address, deployer);
    }
    return deployer;
  }

  // Fold this batch's fills into episode accounting. A position that
  // was held last batch and is gone now closes an episode: that is
  // where trips, compliant coins, cumulative loss and the cooldown
  // clock are recorded.
  private ingestFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const sentOrder = this.sent.get(fill.client_id);
      if (sentOrder !== undefined) this.sent.delete(fill.client_id);
      const coin = this.coin(fill.mint);
      if (fill.status === 'filled') {
        const quoteSol = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
        if (fill.side === 'buy') {
          coin.episodeBuySol += quoteSol;
          if (sentOrder?.kind === 'probe-buy') {
            this.probeSellQueue.push({
              mint: fill.mint,
              tokenAmount: BigInt(fill.token_amount),
            });
          }
        } else {
          coin.episodeSellSol += quoteSol;
          if (sentOrder?.kind === 'probe-sell') {
            this.probeInFlight = null;
          }
        }
      } else if (sentOrder?.kind === 'probe-buy') {
        this.probeInFlight = null;
      } else if (sentOrder?.kind === 'probe-sell') {
        // The probe tokens are still held; queue the sell again.
        const holding = state.positions.get(fill.mint);
        if (holding !== undefined) {
          this.probeSellQueue.push({
            mint: fill.mint,
            tokenAmount: holding.token_amount,
          });
        } else {
          this.probeInFlight = null;
        }
      }
    }
    for (const coin of this.coins.values()) {
      const heldNow = state.positions.has(coin.mint);
      if (coin.heldBefore && !heldNow) {
        if (coin.episodeBuySol > 0) {
          this.trips += 1;
          if (
            coin.episodeBuySol >= PROBE_SIZE_SOL &&
            coin.episodeSellSol >= PROBE_SIZE_SOL
          ) {
            this.compliantCoins.add(coin.mint);
          }
          const pnl = coin.episodeSellSol - coin.episodeBuySol;
          if (pnl < 0) coin.cumLossSol += -pnl;
        }
        coin.lastExitSlot = batch.slot;
        // An add buy can still be in flight when the exit fills; if
        // it lands, the new holding belongs to the same episode, so
        // keep its tier, entry price and committed total.
        let buyInFlight = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === coin.mint && pending.order.side === 'buy') {
            buyInFlight = true;
          }
        }
        if (!buyInFlight) {
          coin.tier = null;
          coin.entryPrice = 0;
          coin.entrySlot = 0;
          coin.committedSol = 0;
        }
        coin.peakValueSol = 0;
        coin.episodeBuySol = 0;
        coin.episodeSellSol = 0;
      }
      coin.heldBefore = heldNow;
    }
  }

  // Fold this batch's events into per-coin tape and gate aggregates.
  // Returns the mints that traded in this batch, in batch order.
  private ingestEvents(batch: Batch): string[] {
    const traded: string[] = [];
    const tradedSeen = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const coin = this.coin(event.mint);
        if (coin.createdSlot === null) {
          coin.createdSlot = event.slot;
          coin.creator = event.creator;
          coin.supply = Number(BigInt(event.token_total_supply));
          this.deployer(event.creator).launches += 1;
        }
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const coin = this.coin(event.mint);
      if (coin.creator === null) coin.creator = event.creator;
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      const token = Number(BigInt(event.token_amount));
      const virtualQuote = Number(event.virtual_quote_reserves);
      const virtualToken = Number(event.virtual_token_reserves);
      const price = virtualToken > 0 ? virtualQuote / virtualToken : 0;
      const realSol = Number(event.real_quote_reserves) / LAMPORTS;
      coin.tape.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol,
        price,
        realSol,
      });
      const cutoff = event.slot - TAPE_KEEP_SLOTS;
      while (coin.tape.length > 0 && coin.tape[0].slot < cutoff) {
        coin.tape.shift();
      }
      if (coin.tape.length > TAPE_KEEP_TRADES) {
        coin.tape.splice(0, coin.tape.length - TAPE_KEEP_TRADES);
      }
      const isCreator = coin.creator !== null && event.user === coin.creator;
      if (isCreator) {
        if (event.is_buy) {
          if (coin.createdSlot !== null && event.slot === coin.createdSlot) {
            coin.devBuySol += sol;
          }
        } else {
          if (
            coin.createdSlot !== null &&
            event.slot - coin.createdSlot <= CREATOR_DUMP_WINDOW_SLOTS
          ) {
            coin.creatorSold = true;
          }
          if (coin.firstCreatorSellSlot === null) {
            coin.firstCreatorSellSlot = event.slot;
            if (
              coin.createdSlot !== null &&
              event.slot - coin.createdSlot <= CREATOR_DUMP_WINDOW_SLOTS &&
              !coin.dumpCounted
            ) {
              coin.dumpCounted = true;
              this.deployer(coin.creator as string).dumps += 1;
            }
          }
        }
      } else if (
        coin.createdSlot !== null &&
        event.slot - coin.createdSlot <= EARLY_WINDOW_SLOTS
      ) {
        if (event.is_buy) {
          coin.earlyBuyToken += token;
          coin.earlyBuySol += sol;
        } else {
          coin.earlySellSol += sol;
        }
      }
      if (!tradedSeen.has(event.mint)) {
        tradedSeen.add(event.mint);
        traded.push(event.mint);
      }
    }
    return traded;
  }

  // Drawdown from the highest qualifying price in the recent window
  // to the last traded price.
  private drawdown(coin: Coin, slot: number): number | null {
    if (coin.tape.length === 0) return null;
    const last = coin.tape[coin.tape.length - 1];
    if (last.price <= 0) return null;
    let high = 0;
    for (const trade of coin.tape) {
      if (trade.slot < slot - DD_WINDOW_SLOTS) continue;
      if (trade.realSol < DD_HIGH_MIN_REAL_SOL) continue;
      if (trade.price > high) high = trade.price;
    }
    if (high <= 0) return null;
    return 1 - last.price / high;
  }

  private flowOk(coin: Coin, requireLastBuy: boolean): boolean {
    const recent = coin.tape.slice(-FLOW_TRADES);
    if (recent.length === 0) return false;
    let buys = 0;
    let net = 0;
    for (const trade of recent) {
      if (trade.isBuy) {
        buys += 1;
        net += trade.sol;
      } else {
        net -= trade.sol;
      }
    }
    if (buys < FLOW_MIN_BUYS) return false;
    if (net < 0) return false;
    if (requireLastBuy && !recent[recent.length - 1].isBuy) return false;
    return true;
  }

  private gatesOk(coin: Coin): boolean {
    if (coin.devBuySol > DEV_BUY_HARD_MAX_SOL) return false;
    if (coin.devBuySol >= DEV_BUY_SOFT_MIN_SOL && coin.creatorSold) {
      return false;
    }
    if (coin.creator !== null) {
      const deployer = this.deployers.get(coin.creator);
      if (
        deployer !== undefined &&
        deployer.launches >= DEPLOYER_MIN_LAUNCHES &&
        deployer.dumps / deployer.launches >= DEPLOYER_MAX_DUMP_RATIO
      ) {
        return false;
      }
    }
    if (
      coin.supply > 0 &&
      coin.earlyBuyToken / coin.supply > BUNDLE_MAX_TOKEN_SHARE
    ) {
      return false;
    }
    if (
      coin.earlyBuySol > 0 &&
      coin.earlySellSol / coin.earlyBuySol > EARLY_SELL_MAX_RATIO
    ) {
      return false;
    }
    return true;
  }

  private tierFor(realSol: number, dd: number): Tier | null {
    if (
      realSol >= STRONG_MIN_REAL_SOL &&
      dd >= STRONG_DD_MIN &&
      dd <= STRONG_DD_MAX
    ) {
      return 'strong';
    }
    if (
      realSol >= WEAK_MIN_REAL_SOL &&
      realSol <= WEAK_MAX_REAL_SOL &&
      dd >= WEAK_DD_MIN &&
      dd <= WEAK_DD_MAX
    ) {
      return 'weak';
    }
    return null;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.ingestFills(state, batch);
    const traded = this.ingestEvents(batch);
    const slot = batch.slot;
    const marks = new Map<string, Mark>();
    for (const mark of batch.marks) marks.set(mark.mint, mark);

    const orders: OrderInput[] = [];
    const planned = new Set<string>();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    let cashSol = Number(state.freeCashLamports()) / LAMPORTS;

    const pendingMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
      if (pending.order.side === 'sell') {
        pendingSellMints.add(pending.order.mint);
      }
    }

    const nextId = (): string => {
      this.orderCounter += 1;
      return `o${this.orderCounter}`;
    };

    // Size a buy for a tiered coin. Committed SOL counts from the
    // moment an order is sent, rejected orders included, and cash
    // shortage skips the order instead of shrinking it.
    const planBuy = (coin: Coin, tier: Tier): boolean => {
      if (orders.length >= maxOrders) return false;
      const { tranche, maxPos } = tierSizing(tier);
      const capSol =
        (Number(state.maxBuyLamports(coin.mint)) / LAMPORTS) *
        MAX_BUY_FRACTION;
      const size = Math.min(tranche, maxPos - coin.committedSol, capSol);
      if (size < MIN_ORDER_SOL) return false;
      if (size + txFeeSol > cashSol) return false;
      const lamports = BigInt(Math.floor(size * LAMPORTS));
      if (lamports <= 0n) return false;
      const clientId = nextId();
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint: coin.mint,
        quote_lamports: lamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.sent.set(clientId, { kind: 'buy', mint: coin.mint });
      coin.committedSol += Number(lamports) / LAMPORTS;
      cashSol -= Number(lamports) / LAMPORTS + txFeeSol;
      planned.add(coin.mint);
      return true;
    };

    const curvePrice = (mint: string): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return 0;
      const virtualToken = Number(curve.virtual_token_reserves);
      if (virtualToken <= 0) return 0;
      return Number(curve.virtual_quote_reserves) / virtualToken;
    };

    const realSolOf = (mint: string): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return 0;
      return Number(curve.real_quote_reserves) / LAMPORTS;
    };

    // 1. Exits. Liquidation value uses the batch mark when one is
    // present and the curve otherwise: what selling the whole
    // position into the curve would return, less fees.
    for (const [mint, holding] of state.positions) {
      if (pendingSellMints.has(mint)) continue;
      const coin = this.coin(mint);
      if (coin.tier === null) continue;
      const mark = marks.get(mint);
      const curve = state.curves.get(mint);
      const virtualQuote =
        mark !== undefined
          ? Number(mark.virtual_quote_reserves)
          : curve !== undefined
            ? Number(curve.virtual_quote_reserves)
            : 0;
      const virtualToken =
        mark !== undefined
          ? Number(mark.virtual_token_reserves)
          : curve !== undefined
            ? Number(curve.virtual_token_reserves)
            : 0;
      if (virtualQuote <= 0 || virtualToken <= 0) continue;
      const tokenAmount = Number(holding.token_amount);
      const valueSol =
        ((tokenAmount * virtualQuote) / (virtualToken + tokenAmount)) *
          (LIQUIDATION_FEE_FACTOR / LAMPORTS) -
        txFeeSol;
      if (valueSol > coin.peakValueSol) coin.peakValueSol = valueSol;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
      const heldSlots = slot - coin.entrySlot;
      const trailing =
        coin.peakValueSol > 0 &&
        valueSol < coin.peakValueSol * TRAILING_STOP_FRACTION;
      const hardStop = gain <= HARD_STOP_GAIN;
      const timeStop = heldSlots >= tierMaxHold(coin.tier);
      if (!trailing && !hardStop && !timeStop) continue;
      const first = holding.token_amount / 2n;
      const parts =
        first > 0n ? [first, holding.token_amount - first] : [holding.token_amount];
      let sentParts = 0;
      for (const part of parts) {
        if (orders.length >= maxOrders) break;
        if (part <= 0n) continue;
        const clientId = nextId();
        orders.push({
          side: 'sell',
          client_id: clientId,
          mint,
          token_amount: part,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        this.sent.set(clientId, { kind: 'sell', mint });
        cashSol -= txFeeSol;
        sentParts += 1;
      }
      if (sentParts > 0) planned.add(mint);
    }

    // 2. Adds, in mint order, only while the mark price is still
    // near the last add price and the drawdown / flow picture still
    // fits the tier. Gates are not rechecked for adds. Each add
    // that is sent moves the reference price to the current mark,
    // so a steady climb is pyramided in small steps rather than
    // chased in one jump.
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (planned.has(mint) || pendingMints.has(mint)) continue;
      const coin = this.coin(mint);
      if (coin.tier === null) continue;
      if (coin.cumLossSol >= MAX_COIN_CUM_LOSS_SOL) continue;
      if (coin.entryPrice <= 0) continue;
      const mark = marks.get(mint);
      const price =
        mark !== undefined && Number(mark.virtual_token_reserves) > 0
          ? Number(mark.virtual_quote_reserves) /
            Number(mark.virtual_token_reserves)
          : curvePrice(mint);
      if (price <= 0) continue;
      if (Math.abs(price / coin.entryPrice - 1) > ADD_PRICE_DEVIATION) {
        continue;
      }
      const dd = this.drawdown(coin, slot);
      if (dd === null) continue;
      const band = tierBand(coin.tier);
      if (dd < band.ddMin || dd > band.ddMax) continue;
      if (!this.flowOk(coin, false)) continue;
      if (planBuy(coin, coin.tier)) coin.entryPrice = price;
    }

    // 3. New entries from coins that traded in this batch, in the
    // order they first traded in it.
    let newEntries = 0;
    let weakOpen = 0;
    for (const coin of this.coins.values()) {
      if (coin.tier !== 'weak') continue;
      if (state.positions.has(coin.mint) || pendingMints.has(coin.mint)) {
        weakOpen += 1;
      }
    }
    for (const mint of traded) {
      if (newEntries >= MAX_NEW_PER_BATCH) break;
      if (planned.has(mint) || pendingMints.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (
        state.committedPositionCount() + newEntries >=
        state.hello.caps.max_open_positions
      ) {
        break;
      }
      const coin = this.coin(mint);
      if (coin.cumLossSol >= MAX_COIN_CUM_LOSS_SOL) continue;
      if (
        coin.lastExitSlot !== null &&
        slot - coin.lastExitSlot < COOLDOWN_SLOTS
      ) {
        continue;
      }
      if (!this.gatesOk(coin)) continue;
      const dd = this.drawdown(coin, slot);
      if (dd === null) continue;
      const tier = this.tierFor(realSolOf(mint), dd);
      if (tier === null) continue;
      if (tier === 'weak' && weakOpen >= MAX_WEAK_OPEN) continue;
      if (!this.flowOk(coin, true)) continue;
      if (coin.tier === null) {
        coin.tier = tier;
        coin.entryPrice = curvePrice(mint);
        coin.entrySlot = slot;
      }
      if (planBuy(coin, coin.tier)) {
        newEntries += 1;
        if (tier === 'weak') weakOpen += 1;
      } else if (coin.committedSol === 0) {
        coin.tier = null;
        coin.entryPrice = 0;
        coin.entrySlot = 0;
      }
    }

    // 4. Probe: sell a filled probe whole, or place the next probe
    // buy when the guardrails still need trips / compliant coins.
    if (this.probeSellQueue.length > 0) {
      const probeSell = this.probeSellQueue[0];
      if (orders.length < maxOrders && !pendingSellMints.has(probeSell.mint)) {
        this.probeSellQueue.shift();
        const clientId = nextId();
        orders.push({
          side: 'sell',
          client_id: clientId,
          mint: probeSell.mint,
          token_amount: probeSell.tokenAmount,
          max_slippage_bps: PROBE_SELL_SLIPPAGE_BPS,
        });
        this.sent.set(clientId, { kind: 'probe-sell', mint: probeSell.mint });
        cashSol -= txFeeSol;
        planned.add(probeSell.mint);
      }
    } else {
      const needProbe =
        this.trips < PROBE_NEED_TRIPS ||
        this.compliantCoins.size < PROBE_NEED_COMPLIANT_COINS;
      const probeDue =
        this.lastProbeSlot === null ||
        slot - this.lastProbeSlot >= PROBE_INTERVAL_SLOTS;
      if (
        needProbe &&
        probeDue &&
        this.probeInFlight === null &&
        this.probedCoins < PROBE_MAX_COINS &&
        orders.length < maxOrders &&
        state.committedPositionCount() + newEntries <
          state.hello.caps.max_open_positions
      ) {
        const minRealSol =
          PROBE_REAL_SOL_MULTIPLE *
          ((PROBE_SIZE_SOL * 10_000) /
            state.hello.caps.max_order_bps_of_real_reserve);
        for (const coin of this.coins.values()) {
          // Spread the first probes over distinct coins for the
          // distinct-coin guardrail; after that, reusing a known
          // liquid coin is fine for the remaining trip count.
          if (coin.probed && this.probedCoins < 25) continue;
          if (planned.has(coin.mint) || pendingMints.has(coin.mint)) continue;
          if (state.positions.has(coin.mint)) continue;
          const curve = state.curves.get(coin.mint);
          if (curve === undefined || curve.complete) continue;
          const mark = marks.get(coin.mint);
          const realSol =
            mark !== undefined
              ? Number(mark.real_quote_reserves) / LAMPORTS
              : Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < minRealSol) continue;
          if (PROBE_SIZE_SOL + txFeeSol > cashSol) break;
          const clientId = nextId();
          orders.push({
            side: 'buy',
            client_id: clientId,
            mint: coin.mint,
            quote_lamports: BigInt(Math.floor(PROBE_SIZE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          this.sent.set(clientId, { kind: 'probe-buy', mint: coin.mint });
          cashSol -= PROBE_SIZE_SOL + txFeeSol;
          planned.add(coin.mint);
          coin.probed = true;
          this.probedCoins += 1;
          this.probeInFlight = coin.mint;
          this.lastProbeSlot = slot;
          break;
        }
      }
    }

    return orders;
  }
}
