import { existsSync, readFileSync, writeFileSync } from "fs";
import { pathToFileURL } from "url";
import dotenv from "dotenv";
import pino from "pino";
import pinoPretty from "pino-pretty";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseUnits,
  formatUnits,
  parseEventLogs,
} from "viem";
import { SignerClient } from "zklighter-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

import OrderbookJson from "./abis/Orderbook.json" with { type: "json" };
import VaultJson from "./abis/LuaRexVault.json" with { type: "json" };
import LensJson from "./abis/OrderbookLens.json" with { type: "json" };
import FactoryJson from "./abis/OrderbookFactory.json" with { type: "json" };

dotenv.config();

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
}, pinoPretty({
  colorize: false,
  translateTime: 'SYS:HH:MM:ss.l',
  ignore: 'pid,hostname',
}));

// ============ CLI Args ============

const FRESH_START = process.argv.includes("--fresh");

// ============ Env Validation ============

const REQUIRED_ENV = ["PRIVATE_KEY", "RPC_URL", "FACTORY_ADDRESS", "LENS_ADDRESS", "VAULT_ADDRESS", "LIGHTER_API_KEY", "LIGHTER_ACCOUNT_INDEX"];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    logger.fatal(`Missing required env var: ${key}`);
    process.exit(1);
  }
}

// ============ Config ============

const LP_PARAM_KEYS = [
  "spreadIntervalS", "pollIntervalS", "volLookbackDays", "requoteThreshold",
  "level0RequoteFactor", "debouncePolls", "safetyFactor", "volRefreshMinutes",
  "numLevels", "levelSizes", "levelSpacing", "updateDecay", "dexRebate", "minSpread",
  "maxDeltaDrift",
];

const PAIR_REQUIRED_KEYS = [
  "name", "baseToken", "quoteToken", "baseDecimals", "quoteDecimals",
  "cexSymbol", "lighterMarketIndex",
  "initialBaseBalance", "initialQuoteBalance", "initialLighterShort",
];

async function loadConfig() {
  if (!existsSync("./config.js")) {
    throw new Error("config.js not found — copy config.example.js and configure your pairs");
  }

  const { default: user } = await import(pathToFileURL("./config.js").href);

  if (!Array.isArray(user.pairs) || user.pairs.length === 0) {
    throw new Error("config.js: 'pairs' must be a non-empty array");
  }

  // Global LP params from top-level keys (shared across pairs unless overridden)
  const globalLP = {};
  for (const k of LP_PARAM_KEYS) {
    if (k in user) globalLP[k] = user[k];
  }

  const pairs = user.pairs.map((p, idx) => {
    const merged = { ...globalLP, ...p };
    // Default cex to "binance" if not specified
    if (!merged.cex) merged.cex = "binance";
    merged.cex = merged.cex.toLowerCase();
    if (!["binance", "coinbase"].includes(merged.cex)) {
      throw new Error(`config.js: pairs[${idx}] invalid cex '${merged.cex}' (must be "binance" or "coinbase")`);
    }
    for (const k of [...PAIR_REQUIRED_KEYS, ...LP_PARAM_KEYS]) {
      if (merged[k] === undefined || merged[k] === null) {
        throw new Error(`config.js: pairs[${idx}] missing required field '${k}' (set per-pair or at top level)`);
      }
    }
    return merged;
  });

  return { ...globalLP, pairs };
}

const config = await loadConfig();
const POLL_INTERVAL_S = Math.min(...config.pairs.map(p => p.pollIntervalS));

// ============ Constants ============

const DEV_MODE = process.env.DEV_MODE === "true";
const Side = { Buy: 0, Sell: 1 };
const ORDER_TYPE_POST_ONLY = 3;

// ============ Clients ============

const account = privateKeyToAccount(process.env.PRIVATE_KEY);
const transport = http(process.env.RPC_URL);
const pub = createPublicClient({ chain: base, transport });
const wallet = createWalletClient({ account, chain: base, transport });

const ABI = {
  ob: OrderbookJson.abi,
  vault: VaultJson.abi,
  lens: LensJson.abi,
  factory: FactoryJson.abi,
};

// ============ Helpers ============

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => logger.info(msg);
const logWarn = (msg) => logger.warn(msg);
const logError = (msg) => logger.error(msg);
const plog = (pair, msg) => logger.info(`[${pair.name}] ${msg}`);
const plogWarn = (pair, msg) => logger.warn(`[${pair.name}] ${msg}`);
const plogError = (pair, msg) => logger.error(`[${pair.name}] ${msg}`);
const plogDebug = (pair, msg) => logger.debug(`[${pair.name}] ${msg}`);

// Price/amount conversion parameterized by token decimals
const toFixed = (n, dec) => {
  const s = n.toFixed(20);
  const dot = s.indexOf('.');
  if (dot === -1) return s + '.' + '0'.repeat(dec);
  return s.slice(0, dot + 1 + dec);
};
const toPrice = (p, dec) => parseUnits(toFixed(p, dec), dec);
const fromPrice = (p, dec) => Number(formatUnits(p, dec));
const toAmount = (a, dec) => parseUnits(toFixed(a, dec), dec);
const fromAmount = (a, dec) => Number(formatUnits(a, dec));

// ============ State Persistence ============

const STATE_FILE = './state.json';

function saveState(pairs) {
  const state = {};
  for (const pair of pairs) {
    state[pair.name] = {
      cumBidFills: pair.cumBidFills,
      cumAskFills: pair.cumAskFills,
      cumHedgeSells: pair.cumHedgeSells,
      cumHedgeBuys: pair.cumHedgeBuys,
      cumBidQuote: pair.cumBidQuote,
      cumAskQuote: pair.cumAskQuote,
    };
  }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function loadState() {
  if (!existsSync(STATE_FILE)) return {};
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  } catch (e) {
    logWarn(`Failed to load ${STATE_FILE} (starting fresh): ${e.message}`);
    return {};
  }
}

// ============ Spot Price (CEX public APIs, no auth) ============

async function fetchBinanceSpotPrice(symbol) {
  const r = await fetch(
    `https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`
  );
  if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
  return parseFloat((await r.json()).price);
}

async function fetchCoinbaseSpotPrice(symbol) {
  const r = await fetch(
    `https://api.exchange.coinbase.com/products/${symbol}/ticker`
  );
  if (!r.ok) throw new Error(`Coinbase HTTP ${r.status}`);
  return parseFloat((await r.json()).price);
}

async function getSpotPrice(pair) {
  const fetchPrice = pair.cex === "coinbase" ? fetchCoinbaseSpotPrice : fetchBinanceSpotPrice;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const price = await fetchPrice(pair.cexSymbol);
      if (!price || isNaN(price)) throw new Error("invalid price");
      pair.cachedSpotPrice = price;
      pair.cachedSpotTs = Date.now();
      return price;
    } catch (e) {
      if (attempt < 2) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (pair.cachedSpotPrice && Date.now() - pair.cachedSpotTs < 30_000) {
        plogWarn(pair, `Spot price fetch failed, using cached ${pair.cachedSpotPrice} (${((Date.now() - pair.cachedSpotTs) / 1000).toFixed(0)}s old): ${e.message}`);
        return pair.cachedSpotPrice;
      }
      throw new Error(`${pair.name} spot price unavailable after 3 retries and no recent cache: ${e.message}`);
    }
  }
}

// ============ Lighter API ============

const LIGHTER_URL = "https://mainnet.zklighter.elliot.ai";
const LIGHTER_API_KEY_INDEX = parseInt(process.env.LIGHTER_API_KEY_INDEX || "3");
const LIGHTER_ACCOUNT_INDEX = parseInt(process.env.LIGHTER_ACCOUNT_INDEX);

let lighterClient = null;
let lighterOrderSeq = 0;
const HEDGE_COOLDOWN_MS = 10_000;
const REPLENISH_DEBOUNCE_MS = 10_000;

async function lighterMarketOrder(pair, side, quantity) {
  const isAsk = side === "SELL";
  const baseAmount = Math.round(quantity * pair.lighterBaseScale);
  if (baseAmount < 1) {
    plogDebug(pair, `Hedge skipped: ${quantity.toFixed(6)} too small for Lighter (baseAmount=${baseAmount})`);
    return null;
  }

  if (DEV_MODE) {
    const price = await getSpotPrice(pair);
    plog(pair, `HEDGE (dev): ${side} ${quantity.toFixed(4)} @ ~${price.toFixed(2)}`);
    return { fillPrice: price, fee: 0 };
  }

  const spotRef = await getSpotPrice(pair);
  const avgExecPrice = Math.round((isAsk ? spotRef * 0.995 : spotRef * 1.005) * pair.lighterPriceScale);
  const clientOrderIndex = ++lighterOrderSeq;

  const [, txHash, err] = await lighterClient.create_market_order(
    pair.lighterMarketIndex,
    clientOrderIndex,
    baseAmount,
    avgExecPrice,
    isAsk,
    false, // reduceOnly
  );

  if (err) throw new Error(`Lighter: ${err}`);
  plog(pair, `Lighter hedge: ${side} ${quantity.toFixed(4)} | tx=${txHash}`);

  return { fillPrice: spotRef, fee: 0 };
}

async function executeHedge(pair, level, side, deltaEth, dexPrice, label) {
  const hedgeSide = side === "bid" ? "SELL" : "BUY";
  const result = await lighterMarketOrder(pair, hedgeSide, deltaEth);
  if (!result) return false;
  const { fillPrice, fee } = result;
  const spreadCapture = Math.abs(dexPrice - fillPrice) / fillPrice;
  const rebateUsd = deltaEth * dexPrice * Math.abs(pair.dexRebate);
  const pnlSign = side === "bid" ? fillPrice - dexPrice : dexPrice - fillPrice;
  const netPnl = rebateUsd - fee + deltaEth * pnlSign;
  plog(pair, `HEDGE L${level}${label}: ${hedgeSide} ${deltaEth.toFixed(5)} | DEX ${side} ${dexPrice.toFixed(2)} → Lighter ${fillPrice.toFixed(2)} | spread=${(spreadCapture * 100).toFixed(4)}% | rebate=$${rebateUsd.toFixed(4)} fee=$${fee.toFixed(4)} | net=$${netPnl.toFixed(4)}`);
}

async function fetchBinanceKlines(symbol, days) {
  const r = await fetch(
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1d&limit=${days}`
  );
  if (!r.ok) throw new Error(`Binance klines HTTP ${r.status}`);
  const klines = await r.json();
  // Binance kline: [openTime, open, high, low, close, ...]
  return klines.map(k => ({ high: parseFloat(k[2]), low: parseFloat(k[3]), close: parseFloat(k[4]) }));
}

async function fetchCoinbaseKlines(symbol, days) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - days * 86400;
  const r = await fetch(
    `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=86400&start=${start}&end=${end}`
  );
  if (!r.ok) throw new Error(`Coinbase klines HTTP ${r.status}`);
  const candles = await r.json();
  // Coinbase candle: [time, low, high, open, close, volume] — returned newest first
  candles.sort((a, b) => a[0] - b[0]);
  return candles.map(k => ({ high: parseFloat(k[2]), low: parseFloat(k[1]), close: parseFloat(k[4]) }));
}

async function getDailyVol(pair) {
  const fetchKlines = pair.cex === "coinbase" ? fetchCoinbaseKlines : fetchBinanceKlines;
  const klines = await fetchKlines(pair.cexSymbol, pair.volLookbackDays);
  if (klines.length === 0) throw new Error(`getDailyVol: no klines returned from ${pair.cex}`);
  // Average daily range (high-low)/close — used for spread sizing
  let rangeSum = 0;
  for (const k of klines) {
    rangeSum += (k.high - k.low) / k.close;
  }
  const range = rangeSum / klines.length;
  // Close-to-close return stdev — used for edit frequency estimate
  const closes = klines.map(k => k.close);
  let sumSq = 0;
  for (let i = 1; i < closes.length; i++) {
    const ret = Math.log(closes[i] / closes[i - 1]);
    sumSq += ret * ret;
  }
  const sigma = Math.sqrt(sumSq / (closes.length - 1));
  return { range, sigma };
}

// spread = safety * dailyVol / sqrt(periodsPerDay)
function calcSpread(pair, dailyVol) {
  return Math.max(pair.minSpread, pair.safetyFactor * dailyVol / Math.sqrt(86400 / pair.spreadIntervalS));
}

// Estimated edits/day using random walk first-passage time
function estimateEditsPerDay(pair, sigma, spread) {
  const thresh = spread * pair.level0RequoteFactor;
  const varPerPoll = (sigma * sigma) * POLL_INTERVAL_S / 86400;
  if (varPerPoll <= 0) return { editsPerDay: 0, secPerEdit: Infinity };
  const pollsPerEvent = (thresh * thresh) / varPerPoll;
  const secPerEvent = pollsPerEvent * POLL_INTERVAL_S;
  const editsPerDay = 2 * 86400 / secPerEvent; // 2 edits per event (bid+ask)
  return { editsPerDay, secPerEdit: secPerEvent / 2 };
}

// ============ Contract Reads ============

const rc = (addr, abi, fn, args = []) =>
  pub.readContract({ address: addr, abi, functionName: fn, args });

const getMarket = (base, quote) =>
  rc(process.env.FACTORY_ADDRESS, ABI.factory, "getMarketByPair", [base, quote]);

async function getConfig(m) {
  const minSize = await rc(m, ABI.ob, "minOrderSize");
  return { minSize };
}

const getMyOrders = (m) =>
  rc(process.env.LENS_ADDRESS, ABI.lens, "getActiveOrders", [
    m,
    account.address,
  ]);

const getOrder = (m, id) => rc(m, ABI.ob, "getOrder", [id]);
const safeGetOrder = async (m, id) => {
  try { return await getOrder(m, id); } catch (e) {
    logError(`getOrder(${id}) failed: ${e.message}`);
    return null;
  }
};
const wouldMatch = (m, side, price) => rc(m, ABI.ob, "wouldMatch", [side, price]);

const getBalance = (token) =>
  rc(process.env.VAULT_ADDRESS, ABI.vault, "getAvailableBalance", [
    account.address,
    token,
  ]);

// ============ Contract Writes ============

let txNonce = null;
let txQueue = Promise.resolve();

function wc(addr, abi, fn, args) {
  const pending = txQueue.then(async () => {
    if (txNonce === null) {
      txNonce = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
    }
    const { request, result } = await pub.simulateContract({
      address: addr,
      abi,
      functionName: fn,
      args,
      account,
    });
    const nonce = txNonce++;
    try {
      const hash = await wallet.writeContract({ ...request, nonce });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      return { result, receipt };
    } catch (e) {
      txNonce = null; // re-fetch from network on next call
      throw e;
    }
  });
  // Chain next call after this one settles (success or failure)
  txQueue = pending.catch(() => {});
  return pending;
}

function fmtGas(receipt) {
  const cost = receipt.gasUsed * receipt.effectiveGasPrice;
  return `${receipt.gasUsed} gas, ${Number(formatUnits(cost, 18)).toFixed(8)} ETH`;
}

// PostOnly: reverts if order would cross the book (ensures maker only)
async function createOrder(m, side, price, amount) {
  const { receipt } = await wc(m, ABI.ob, "createOrder", [
    side,
    price,
    amount,
    ORDER_TYPE_POST_ONLY,
  ]);
  // Extract real order ID from receipt event (simulateContract result is stale with pending txs)
  const logs = parseEventLogs({ abi: ABI.ob, logs: receipt.logs, eventName: 'OrderCreated' });
  if (logs.length === 0) throw new Error('No OrderCreated event in receipt');
  const orderId = logs[0].args.orderId;
  return { orderId, receipt };
}

// edits: array of [orderId, newPrice, newAmount]
// newPrice=0 keeps current price (skips price level reorg, ~12k gas vs ~100k)
// newAmount=0 keeps current amount
async function editBatch(m, edits) {
  const { receipt } = await wc(m, ABI.ob, "editOrderBatch", [edits]);
  return receipt;
}

async function cancelBatch(m, ids) {
  const { receipt } = await wc(m, ABI.ob, "cancelOrderBatch", [ids]);
  return receipt;
}

// ============ Main ============

async function main() {
  log("=== LuaRex Multi-Pair LP ===");
  if (FRESH_START) log("Mode: --fresh (cancel all existing orders)");
  log(`Wallet: ${account.address}`);
  log(`Pairs: ${config.pairs.map(p => p.name).join(", ")}`);
  log(`Global: poll=${POLL_INTERVAL_S}s`);

  // Initialize Lighter client
  lighterClient = new SignerClient(
    LIGHTER_URL,
    process.env.LIGHTER_API_KEY,
    LIGHTER_API_KEY_INDEX,
    LIGHTER_ACCOUNT_INDEX,
  );
  lighterClient.check_client();
  log(`Lighter: initialized, account=${LIGHTER_ACCOUNT_INDEX}`);

  // Vault balances for unique tokens across all pairs
  const tokenSet = new Map(); // address → decimals
  for (const pair of config.pairs) {
    tokenSet.set(pair.baseToken, pair.baseDecimals);
    tokenSet.set(pair.quoteToken, pair.quoteDecimals);
  }
  const tokenAddrs = [...tokenSet.keys()];
  const tokenBals = await Promise.all(tokenAddrs.map(t => getBalance(t)));
  const vaultBalances = new Map(); // address → { raw: bigint, decimals: number }
  for (let i = 0; i < tokenAddrs.length; i++) {
    vaultBalances.set(tokenAddrs[i], { raw: tokenBals[i], decimals: tokenSet.get(tokenAddrs[i]) });
    log(`Vault: ${formatUnits(tokenBals[i], tokenSet.get(tokenAddrs[i]))} (${tokenAddrs[i].slice(0, 10)}...)`);
  }

  // Validate per-pair balance allocations against vault balances
  const allocations = new Map(); // token address → total allocated (float)
  for (const pair of config.pairs) {
    allocations.set(pair.baseToken, (allocations.get(pair.baseToken) || 0) + pair.initialBaseBalance);
    allocations.set(pair.quoteToken, (allocations.get(pair.quoteToken) || 0) + pair.initialQuoteBalance);
  }
  for (const [token, allocated] of allocations) {
    const vb = vaultBalances.get(token);
    const actual = Number(formatUnits(vb.raw, vb.decimals));
    if (allocated > actual) {
      logWarn(`Allocated ${allocated} of ${token.slice(0, 10)}... across pairs exceeds vault balance ${actual.toFixed(6)}`);
    }
  }
  for (const pair of config.pairs) {
    const netPosition = pair.initialBaseBalance - pair.initialLighterShort;
    plog(pair, `Allocation: base=${pair.initialBaseBalance} quote=${pair.initialQuoteBalance} lighterShort=${pair.initialLighterShort} -> netPosition=${netPosition.toFixed(6)}`);
  }

  // Initialize per-pair state
  for (const pair of config.pairs) {
    pair.market = await getMarket(pair.baseToken, pair.quoteToken);
    pair.cfg = await getConfig(pair.market);
    plog(pair, `Market: ${pair.market}`);
    plog(pair, `Market config: minOrder=${pair.cfg.minSize}`);

    pair.vol = await getDailyVol(pair);
    pair.spread = calcSpread(pair, pair.vol.range);
    pair.volTs = Date.now();
    pair.est = estimateEditsPerDay(pair, pair.vol.sigma, pair.spread);
    plog(pair, `Vol: range=${(pair.vol.range * 100).toFixed(2)}%/day, sigma=${(pair.vol.sigma * 100).toFixed(2)}%/day -> Spread: ${(pair.spread * 100).toFixed(4)}%`);
    plog(pair, `Estimated: ${pair.est.editsPerDay.toFixed(0)} edits/day, 1 edit/${pair.est.secPerEdit.toFixed(1)}s`);
    plog(pair, `Params: spread_interval=${pair.spreadIntervalS}s, levels=${pair.numLevels}, sizes=[${pair.levelSizes}], safety=${pair.safetyFactor}x`);

    pair.targetSizes = pair.levelSizes.map(s => toAmount(s, pair.baseDecimals));
    const totalPerSide = pair.levelSizes.slice(0, pair.numLevels).reduce((a, b) => a + b, 0);
    plog(pair, `Order sizes: [${pair.targetSizes.map(s => fromAmount(s, pair.baseDecimals))}], total=${totalPerSide.toFixed(4)}/side`);

    // Runtime state
    pair.bids = Array.from({length: pair.numLevels}, () => ({ id: null, hedged: 0n, fillWatermark: 0n }));
    pair.asks = Array.from({length: pair.numLevels}, () => ({ id: null, hedged: 0n, fillWatermark: 0n }));
    pair.cumBidFills = 0;
    pair.cumAskFills = 0;
    pair.cumHedgeSells = 0;
    pair.cumHedgeBuys = 0;
    pair.cumBidQuote = 0;
    pair.cumAskQuote = 0;
    pair.debounce = Array.from({length: pair.numLevels}, () => ({ bid: 0, ask: 0 }));
    pair.replenishFirstSeen = Array.from({length: pair.numLevels}, () => ({ bid: 0, ask: 0 }));
    pair.hedgeCooldowns = new Map();
    pair.cachedSpotPrice = null;
    pair.cachedSpotTs = 0;
    pair.lastReadPrice = 0;
    pair.lastReadTs = 0;
    pair.lastOrderStates = new Array(pair.numLevels * 2).fill(null);
  }

  // Restore persisted state from previous session
  if (!FRESH_START) {
    const saved = loadState();
    for (const pair of config.pairs) {
      const s = saved[pair.name];
      if (s) {
        pair.cumBidFills = s.cumBidFills || 0;
        pair.cumAskFills = s.cumAskFills || 0;
        pair.cumHedgeSells = s.cumHedgeSells || 0;
        pair.cumHedgeBuys = s.cumHedgeBuys || 0;
        pair.cumBidQuote = s.cumBidQuote || 0;
        pair.cumAskQuote = s.cumAskQuote || 0;
        const effBase = (pair.initialBaseBalance + pair.cumBidFills - pair.cumAskFills).toFixed(6);
        const effQuote = (pair.initialQuoteBalance - pair.cumBidQuote + pair.cumAskQuote).toFixed(2);
        plog(pair, `Restored state: bidFills=${pair.cumBidFills.toFixed(6)} askFills=${pair.cumAskFills.toFixed(6)} | effective base=${effBase} quote=${effQuote}`);
      }
    }
  }

  // Order recovery per pair
  for (const pair of config.pairs) {
    const existing = await getMyOrders(pair.market);
    if (FRESH_START) {
      if (existing.length > 0) {
        const ids = existing.map(o => o.id);
        plog(pair, `--fresh: cancelling ${ids.length} existing order(s)...`);
        const receipt = await cancelBatch(pair.market, ids);
        plog(pair, `Cancelled all orders | ${fmtGas(receipt)}`);
      } else {
        plog(pair, `--fresh: no existing orders to cancel`);
      }
    } else {
      const existingBuys = existing.filter(o => Number(o.side) === Side.Buy);
      const existingSells = existing.filter(o => Number(o.side) === Side.Sell);
      existingBuys.sort((a, b) => (b.price > a.price ? 1 : b.price < a.price ? -1 : 0));
      existingSells.sort((a, b) => (a.price > b.price ? 1 : a.price < b.price ? -1 : 0));

      const staleIds = [];
      for (let i = 0; i < existingBuys.length; i++) {
        if (i < pair.numLevels) {
          pair.bids[i].id = existingBuys[i].id;
        } else {
          staleIds.push(existingBuys[i].id);
        }
      }
      for (let i = 0; i < existingSells.length; i++) {
        if (i < pair.numLevels) {
          pair.asks[i].id = existingSells[i].id;
        } else {
          staleIds.push(existingSells[i].id);
        }
      }
      if (staleIds.length > 0) {
        plog(pair, `Cancelling ${staleIds.length} extra order(s)`);
        await cancelBatch(pair.market, staleIds);
      }

      // Initialize hedged amounts from on-chain filled state
      const recoveryReads = [];
      for (let i = 0; i < pair.numLevels; i++) {
        recoveryReads.push(pair.bids[i].id ? safeGetOrder(pair.market, pair.bids[i].id) : null);
        recoveryReads.push(pair.asks[i].id ? safeGetOrder(pair.market, pair.asks[i].id) : null);
      }
      const recoveryResults = await Promise.all(recoveryReads);
      for (let i = 0; i < pair.numLevels; i++) {
        const bidO = recoveryResults[i * 2];
        const askO = recoveryResults[i * 2 + 1];
        if (bidO) {
          pair.bids[i].hedged = bidO.filled;
          pair.bids[i].fillWatermark = bidO.filled;
          plog(pair, `Recovered bid L${i} #${pair.bids[i].id} @ ${fromPrice(bidO.price, pair.quoteDecimals)}, filled=${fromAmount(bidO.filled, pair.baseDecimals)}`);
        }
        if (askO) {
          pair.asks[i].hedged = askO.filled;
          pair.asks[i].fillWatermark = askO.filled;
          plog(pair, `Recovered ask L${i} #${pair.asks[i].id} @ ${fromPrice(askO.price, pair.quoteDecimals)}, filled=${fromAmount(askO.filled, pair.baseDecimals)}`);
        }
      }
    }
  }

  // Graceful shutdown: cancel all open orders across all pairs
  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${sig} received, cancelling open orders...`);
    for (const pair of config.pairs) {
      const ids = [...pair.bids, ...pair.asks].map(o => o.id).filter(Boolean);
      if (ids.length > 0) {
        try {
          const receipt = await cancelBatch(pair.market, ids);
          plog(pair, `Cancelled ${ids.length} order(s) | ${fmtGas(receipt)}`);
        } catch (e) {
          plogError(pair, `Cancel failed: ${e.message}`);
        }
      }
    }
    saveState(config.pairs);
    log("Shutdown complete. State saved.");
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Gas stats - dynamically updated from chain gas price + ETH/USD
  let usdPerGas = 0.001 / 100_000; // fallback
  let gasPriceTs = 0;
  const GAS_PRICE_REFRESH_MS = 60_000;

  async function refreshUsdPerGas() {
    try {
      const [gasPrice, ethUsd] = await Promise.all([
        pub.getGasPrice(),
        fetchBinanceSpotPrice("ETHUSDT"),
      ]);
      usdPerGas = Number(formatUnits(gasPrice, 18)) * ethUsd;
      gasPriceTs = Date.now();
    } catch (e) {
      logWarn(`Gas price refresh failed: ${e.message}`);
    }
  }
  await refreshUsdPerGas();

  let totalGasUsed = 0n;
  const gasStart = Date.now();
  const STATS_LOG_MS = 5_000;
  let statsTs = Date.now();
  let pollCount = 0;

  // Conditional read state constants
  const SKIP_READ_THRESHOLD = 0.0002; // 0.02% price movement
  const FORCE_READ_INTERVAL_S = 30;   // force read every 30s for fill detection

  log("Entering main loop...\n");

  // ---- Main Loop ----
  while (true) {
    pollCount++;

    for (const pair of config.pairs) {
      try {
        // Refresh volatility periodically
        if (Date.now() - pair.volTs > pair.volRefreshMinutes * 60_000) {
          pair.vol = await getDailyVol(pair);
          pair.spread = calcSpread(pair, pair.vol.range);
          pair.est = estimateEditsPerDay(pair, pair.vol.sigma, pair.spread);
          pair.volTs = Date.now();
          plog(pair,
            `Vol refresh: range=${(pair.vol.range * 100).toFixed(2)}%, sigma=${(pair.vol.sigma * 100).toFixed(2)}% -> Spread: ${(pair.spread * 100).toFixed(4)}%, est ${pair.est.editsPerDay.toFixed(0)} edits/day`
          );
        }

        const half = pair.spread / 2;
        const ref = await getSpotPrice(pair);

        // Compute target prices for all levels
        // Level i offset = (i+1)^LEVEL_SPACING * half (exponential spacing)
        const bidPrices = [];
        const askPrices = [];
        for (let i = 0; i < pair.numLevels; i++) {
          const offset = Math.pow(i + 1, pair.levelSpacing) * half;
          bidPrices[i] = toPrice(ref * (1 - offset), pair.quoteDecimals);
          askPrices[i] = toPrice(ref * (1 + offset), pair.quoteDecimals);
        }
        // Safety: ensure each bid < corresponding ask
        for (let i = 0; i < pair.numLevels; i++) {
          if (bidPrices[i] >= askPrices[i]) {
            askPrices[i] = bidPrices[i] + 1n;
          }
        }

        // ---- Phase 1: Read all active order states via multicall ----
        // Skip reads when price is stable and we read recently (saves RPC calls)
        const priceDrift = pair.lastReadPrice > 0 ? Math.abs(ref - pair.lastReadPrice) / pair.lastReadPrice : Infinity;
        const timeSinceRead = (Date.now() - pair.lastReadTs) / 1000;
        const skipRead = priceDrift < SKIP_READ_THRESHOLD && timeSinceRead < FORCE_READ_INTERVAL_S;

        let orderStates;
        if (skipRead) {
          orderStates = pair.lastOrderStates;
        } else {
          const multicallContracts = [];
          const multicallMap = []; // tracks index mapping: {slot, isNull}
          for (let i = 0; i < pair.numLevels; i++) {
            if (pair.bids[i].id) {
              multicallContracts.push({ address: pair.market, abi: ABI.ob, functionName: 'getOrder', args: [pair.bids[i].id] });
              multicallMap.push({ slot: i * 2, isNull: false });
            } else {
              multicallMap.push({ slot: i * 2, isNull: true });
            }
            if (pair.asks[i].id) {
              multicallContracts.push({ address: pair.market, abi: ABI.ob, functionName: 'getOrder', args: [pair.asks[i].id] });
              multicallMap.push({ slot: i * 2 + 1, isNull: false });
            } else {
              multicallMap.push({ slot: i * 2 + 1, isNull: true });
            }
          }
          orderStates = new Array(pair.numLevels * 2).fill(null);
          if (multicallContracts.length > 0) {
            try {
              const results = await pub.multicall({ contracts: multicallContracts, allowFailure: true });
              let ri = 0;
              for (const entry of multicallMap) {
                if (!entry.isNull) {
                  const r = results[ri++];
                  orderStates[entry.slot] = r.status === 'success' ? r.result : null;
                  if (r.status !== 'success') {
                    plogWarn(pair, `getOrder multicall slot ${entry.slot} failed: ${r.error?.message || 'unknown'}`);
                  }
                }
              }
            } catch (e) {
              plogWarn(pair, `Multicall failed, falling back: ${e.message}`);
              for (const entry of multicallMap) {
                if (!entry.isNull) {
                  const id = entry.slot % 2 === 0 ? pair.bids[entry.slot / 2].id : pair.asks[(entry.slot - 1) / 2].id;
                  orderStates[entry.slot] = await safeGetOrder(pair.market, id);
                }
              }
            }
          }
          pair.lastReadPrice = ref;
          pair.lastReadTs = Date.now();
          pair.lastOrderStates = orderStates;
        }
        // Clear stale IDs: if we expected an order but getOrder failed/returned null, reset the slot
        for (let i = 0; i < pair.numLevels; i++) {
          if (pair.bids[i].id && !orderStates[i * 2]) {
            plogWarn(pair, `Bid L${i} #${pair.bids[i].id} unreadable, clearing slot`);
            pair.bids[i].id = null; pair.bids[i].hedged = 0n; pair.bids[i].fillWatermark = 0n;
          }
          if (pair.asks[i].id && !orderStates[i * 2 + 1]) {
            plogWarn(pair, `Ask L${i} #${pair.asks[i].id} unreadable, clearing slot`);
            pair.asks[i].id = null; pair.asks[i].hedged = 0n; pair.asks[i].fillWatermark = 0n;
          }
        }

        // ---- Phase 2: Check ALL orders for fills → hedge (every poll, all levels) ----
        for (let i = 0; i < pair.numLevels; i++) {
          const bidO = orderStates[i * 2];
          const askO = orderStates[i * 2 + 1];

          // Bid fill: bought base on DEX → sell on Lighter
          if (bidO && bidO.filled > pair.bids[i].hedged) {
            // Accumulate new fills since last watermark (prevents double-counting on hedge retry)
            if (bidO.filled > pair.bids[i].fillWatermark) {
              const newFill = fromAmount(bidO.filled - pair.bids[i].fillWatermark, pair.baseDecimals);
              pair.cumBidFills += newFill;
              pair.cumBidQuote += newFill * fromPrice(bidO.price, pair.quoteDecimals);
              pair.bids[i].fillWatermark = bidO.filled;
            }
            const cdKey = `bid${i}`;
            if (pair.hedgeCooldowns.has(cdKey) && Date.now() - pair.hedgeCooldowns.get(cdKey) < HEDGE_COOLDOWN_MS) {
              // Skip: cooling down after recent failure
            } else {
              const deltaEth = fromAmount(bidO.filled - pair.bids[i].hedged, pair.baseDecimals);
              const dexPrice = fromPrice(bidO.price, pair.quoteDecimals);
              try {
                const hedged = await executeHedge(pair, i, "bid", deltaEth, dexPrice, "");
                if (hedged === false) continue;
                pair.hedgeCooldowns.delete(cdKey);
                pair.cumHedgeSells += deltaEth;
                pair.bids[i].hedged = bidO.filled;
              } catch (e) {
                pair.hedgeCooldowns.set(cdKey, Date.now());
                plogWarn(pair, `Hedge SELL L${i} failed (cooling ${HEDGE_COOLDOWN_MS/1000}s): ${e.message}`);
              }
            }
          }

          // Ask fill: sold base on DEX → buy on Lighter
          if (askO && askO.filled > pair.asks[i].hedged) {
            // Accumulate new fills since last watermark (prevents double-counting on hedge retry)
            if (askO.filled > pair.asks[i].fillWatermark) {
              const newFill = fromAmount(askO.filled - pair.asks[i].fillWatermark, pair.baseDecimals);
              pair.cumAskFills += newFill;
              pair.cumAskQuote += newFill * fromPrice(askO.price, pair.quoteDecimals);
              pair.asks[i].fillWatermark = askO.filled;
            }
            const cdKey = `ask${i}`;
            if (pair.hedgeCooldowns.has(cdKey) && Date.now() - pair.hedgeCooldowns.get(cdKey) < HEDGE_COOLDOWN_MS) {
              // Skip: cooling down after recent failure
            } else {
              const deltaEth = fromAmount(askO.filled - pair.asks[i].hedged, pair.baseDecimals);
              const dexPrice = fromPrice(askO.price, pair.quoteDecimals);
              try {
                const hedged = await executeHedge(pair, i, "ask", deltaEth, dexPrice, "");
                if (hedged === false) continue;
                pair.hedgeCooldowns.delete(cdKey);
                pair.cumHedgeBuys += deltaEth;
                pair.asks[i].hedged = askO.filled;
              } catch (e) {
                pair.hedgeCooldowns.set(cdKey, Date.now());
                plogWarn(pair, `Hedge BUY L${i} failed (cooling ${HEDGE_COOLDOWN_MS/1000}s): ${e.message}`);
              }
            }
          }

          // Detect fully filled bid → hedge remainder, clear slot
          if (bidO && !bidO.active) {
            // Accumulate any remaining fills not yet watermarked
            if (bidO.filled > pair.bids[i].fillWatermark) {
              const remainingFill = fromAmount(bidO.filled - pair.bids[i].fillWatermark, pair.baseDecimals);
              pair.cumBidFills += remainingFill;
              pair.cumBidQuote += remainingFill * fromPrice(bidO.price, pair.quoteDecimals);
            }
            const cdKey = `bid${i}_final`;
            const onCooldown = pair.hedgeCooldowns.has(cdKey) && Date.now() - pair.hedgeCooldowns.get(cdKey) < HEDGE_COOLDOWN_MS;
            if (pair.targetSizes[i] > pair.bids[i].hedged && !onCooldown) {
              const deltaEth = fromAmount(pair.targetSizes[i] - pair.bids[i].hedged, pair.baseDecimals);
              const dexPrice = fromPrice(bidO.price, pair.quoteDecimals);
              try {
                const hedged = await executeHedge(pair, i, "bid", deltaEth, dexPrice, " (final)");
                if (hedged === false) continue;
                pair.hedgeCooldowns.delete(cdKey);
                pair.cumHedgeSells += deltaEth;
              } catch (e) {
                pair.hedgeCooldowns.set(cdKey, Date.now());
                plogWarn(pair, `Hedge SELL L${i} (final) failed (cooling ${HEDGE_COOLDOWN_MS/1000}s): ${e.message}`);
              }
            }
            plog(pair, `Bid L${i} #${pair.bids[i].id} fully filled`);
            pair.bids[i].id = null;
            pair.bids[i].hedged = 0n;
            pair.bids[i].fillWatermark = 0n;
          }

          // Detect fully filled ask → hedge remainder, clear slot
          if (askO && !askO.active) {
            // Accumulate any remaining fills not yet watermarked
            if (askO.filled > pair.asks[i].fillWatermark) {
              const remainingFill = fromAmount(askO.filled - pair.asks[i].fillWatermark, pair.baseDecimals);
              pair.cumAskFills += remainingFill;
              pair.cumAskQuote += remainingFill * fromPrice(askO.price, pair.quoteDecimals);
            }
            const cdKey = `ask${i}_final`;
            const onCooldown = pair.hedgeCooldowns.has(cdKey) && Date.now() - pair.hedgeCooldowns.get(cdKey) < HEDGE_COOLDOWN_MS;
            if (pair.targetSizes[i] > pair.asks[i].hedged && !onCooldown) {
              const deltaEth = fromAmount(pair.targetSizes[i] - pair.asks[i].hedged, pair.baseDecimals);
              const dexPrice = fromPrice(askO.price, pair.quoteDecimals);
              try {
                const hedged = await executeHedge(pair, i, "ask", deltaEth, dexPrice, " (final)");
                if (hedged === false) continue;
                pair.hedgeCooldowns.delete(cdKey);
                pair.cumHedgeBuys += deltaEth;
              } catch (e) {
                pair.hedgeCooldowns.set(cdKey, Date.now());
                plogWarn(pair, `Hedge BUY L${i} (final) failed (cooling ${HEDGE_COOLDOWN_MS/1000}s): ${e.message}`);
              }
            }
            plog(pair, `Ask L${i} #${pair.asks[i].id} fully filled`);
            pair.asks[i].id = null;
            pair.asks[i].hedged = 0n;
            pair.asks[i].fillWatermark = 0n;
          }
        }

        // ---- Phase 3: Build edits for levels due this poll ----
        // Price edit (~100k gas) only when drift exceeds scaled threshold
        // Deeper levels tolerate more drift: threshold scales by (i+1)
        // Amount-only replenish (~30k gas) for partial fills
        const edits = [];
        const reasons = [];

        // Track best bid/ask across our own non-crossed orders for local crossing check
        // (wouldMatch doesn't catch self-crossing on thin books)
        // Exclude crossed orders (bid >= ref or ask <= ref) — they'll be edited via the CROSSED path
        let bestBid = 0n;
        let bestAsk = 0n; // 0 = no asks
        for (let i = 0; i < pair.numLevels; i++) {
          const b = orderStates[i * 2];
          const a = orderStates[i * 2 + 1];
          if (b && b.active && b.price > bestBid && fromPrice(b.price, pair.quoteDecimals) < ref) bestBid = b.price;
          if (a && a.active && (bestAsk === 0n || a.price < bestAsk) && fromPrice(a.price, pair.quoteDecimals) > ref) bestAsk = a.price;
        }

        const bidWouldCross = (tp) => bestAsk > 0n && tp >= bestAsk;
        const askWouldCross = (tp) => bestBid > 0n && tp <= bestBid;

        // Compute available budget for replenishment decisions
        const effectiveBase = pair.initialBaseBalance + pair.cumBidFills - pair.cumAskFills;
        const effectiveQuote = pair.initialQuoteBalance - pair.cumBidQuote + pair.cumAskQuote;
        let committedAskBase = 0;
        let committedBidQuote = 0;
        for (let i = 0; i < pair.numLevels; i++) {
          const b = orderStates[i * 2];
          const a = orderStates[i * 2 + 1];
          if (pair.asks[i].id && a && a.active) committedAskBase += fromAmount(a.amount - a.filled, pair.baseDecimals);
          if (pair.bids[i].id && b && b.active) committedBidQuote += fromAmount(b.amount - b.filled, pair.baseDecimals) * fromPrice(b.price, pair.quoteDecimals);
        }
        let availableBase = effectiveBase - committedAskBase;
        let availableQuote = effectiveQuote - committedBidQuote;

        for (let i = 0; i < pair.numLevels; i++) {
          const bidO = orderStates[i * 2];
          const askO = orderStates[i * 2 + 1];

          // Safety: force immediate update if order crossed to wrong side of mid
          const bidCrossed = bidO && bidO.active && fromPrice(bidO.price, pair.quoteDecimals) >= ref;
          const askCrossed = askO && askO.active && fromPrice(askO.price, pair.quoteDecimals) <= ref;

          // Level i is due when pollCount % (UPDATE_DECAY^i) === 0, OR if crossed mid
          const isDue = pollCount % (pair.updateDecay ** i) === 0;
          if (!isDue && !bidCrossed && !askCrossed) continue;

          const driftThreshold = pair.spread * (i === 0 ? pair.level0RequoteFactor : pair.requoteThreshold * (i + 1));

          if (pair.bids[i].id && bidO && bidO.active) {
            const drift = (fromPrice(bidO.price, pair.quoteDecimals) - fromPrice(bidPrices[i], pair.quoteDecimals)) / ref; // positive = bid too high (dangerous)
            const partial = bidO.amount - bidO.filled < pair.targetSizes[i];
            const replenishBase = partial ? fromAmount(pair.targetSizes[i] - (bidO.amount - bidO.filled), pair.baseDecimals) : 0;
            const replenishQuoteCost = replenishBase * fromPrice(bidPrices[i], pair.quoteDecimals);
            let canReplenish = false;
            if (partial) {
              if (pair.replenishFirstSeen[i].bid === 0) pair.replenishFirstSeen[i].bid = Date.now();
              canReplenish = Date.now() - pair.replenishFirstSeen[i].bid >= REPLENISH_DEBOUNCE_MS
                && replenishQuoteCost <= availableQuote;
            } else {
              pair.replenishFirstSeen[i].bid = 0;
            }
            const bidNeedsPrice = drift > driftThreshold || drift < -driftThreshold * 2;
            if (bidCrossed || bidNeedsPrice) {
              // Debounce: require consecutive polls exceeding threshold (bypass for crossed orders)
              if (!bidCrossed) {
                pair.debounce[i].bid++;
                if (pair.debounce[i].bid < pair.debouncePolls) {
                  plogDebug(pair, `Bid L${i} debouncing ${pair.debounce[i].bid}/${pair.debouncePolls} drift=${(drift*100).toFixed(4)}% thresh=${(driftThreshold*100).toFixed(4)}% current=${fromPrice(bidO.price, pair.quoteDecimals)} target=${fromPrice(bidPrices[i], pair.quoteDecimals)}`);
                } else {
                  pair.debounce[i].bid = 0;
                  const tp = bidPrices[i];
                  const localCross = bidWouldCross(tp);
                  const onChainCross = !localCross && await wouldMatch(pair.market, Side.Buy, tp);
                  if (localCross || onChainCross) {
                    plogWarn(pair, `Bid L${i} edit skipped: target=${fromPrice(tp, pair.quoteDecimals)} current=${fromPrice(bidO.price, pair.quoteDecimals)} ref=${ref.toFixed(2)} bestBid=${bestBid > 0n ? fromPrice(bestBid, pair.quoteDecimals) : 'none'} bestAsk=${bestAsk > 0n ? fromPrice(bestAsk, pair.quoteDecimals) : 'none'} reason=${localCross ? 'localCross' : 'onChainWouldMatch'} drift=${(drift*100).toFixed(4)}%`);
                  } else {
                    const newAmt = canReplenish ? pair.targetSizes[i] + bidO.filled : 0n;
                    edits.push([pair.bids[i].id, tp, newAmt]);
                    if (tp > bestBid) bestBid = tp;
                    if (canReplenish) { pair.replenishFirstSeen[i].bid = 0; availableQuote -= replenishQuoteCost; }
                    reasons.push(`bidL${i} ${fromPrice(bidO.price, pair.quoteDecimals)}->${fromPrice(tp, pair.quoteDecimals)}${canReplenish ? '+replenish' : ''}`);
                  }
                }
              } else {
                pair.debounce[i].bid = 0;
                const tp = toPrice(ref * (1 - Math.pow(i + 2, pair.levelSpacing) * half), pair.quoteDecimals);
                const localCrossBid = bidWouldCross(tp);
                const onChainCrossBid = !localCrossBid && await wouldMatch(pair.market, Side.Buy, tp);
                if (localCrossBid || onChainCrossBid) {
                  plogWarn(pair, `Bid L${i} CROSSED edit skipped: target=${fromPrice(tp, pair.quoteDecimals)} current=${fromPrice(bidO.price, pair.quoteDecimals)} ref=${ref.toFixed(2)} bestBid=${bestBid > 0n ? fromPrice(bestBid, pair.quoteDecimals) : 'none'} bestAsk=${bestAsk > 0n ? fromPrice(bestAsk, pair.quoteDecimals) : 'none'} reason=${localCrossBid ? 'localCross' : 'onChainWouldMatch'}`);
                } else {
                  const newAmt = canReplenish ? pair.targetSizes[i] + bidO.filled : 0n;
                  edits.push([pair.bids[i].id, tp, newAmt]);
                  if (tp > bestBid) bestBid = tp;
                  if (canReplenish) { pair.replenishFirstSeen[i].bid = 0; availableQuote -= replenishQuoteCost; }
                  reasons.push(`bidL${i} ${fromPrice(bidO.price, pair.quoteDecimals)}->${fromPrice(tp, pair.quoteDecimals)} CROSSED+margin${canReplenish ? '+replenish' : ''}`);
                }
              }
            } else {
              pair.debounce[i].bid = 0; // drift dropped below threshold, reset counter
              if (i === 0 && isDue && canReplenish) {
                edits.push([pair.bids[i].id, 0n, pair.targetSizes[i] + bidO.filled]);
                pair.replenishFirstSeen[i].bid = 0;
                availableQuote -= replenishQuoteCost;
                reasons.push(`bidL${i} replenish`);
              }
            }
          }

          if (pair.asks[i].id && askO && askO.active) {
            const drift = (fromPrice(askPrices[i], pair.quoteDecimals) - fromPrice(askO.price, pair.quoteDecimals)) / ref; // positive = ask too low (dangerous)
            const partial = askO.amount - askO.filled < pair.targetSizes[i];
            const replenishBaseCost = partial ? fromAmount(pair.targetSizes[i] - (askO.amount - askO.filled), pair.baseDecimals) : 0;
            let canReplenish = false;
            if (partial) {
              if (pair.replenishFirstSeen[i].ask === 0) pair.replenishFirstSeen[i].ask = Date.now();
              canReplenish = Date.now() - pair.replenishFirstSeen[i].ask >= REPLENISH_DEBOUNCE_MS
                && replenishBaseCost <= availableBase;
            } else {
              pair.replenishFirstSeen[i].ask = 0;
            }
            const askNeedsPrice = drift > driftThreshold || drift < -driftThreshold * 2;
            if (askCrossed || askNeedsPrice) {
              // Debounce: require consecutive polls exceeding threshold (bypass for crossed orders)
              if (!askCrossed) {
                pair.debounce[i].ask++;
                if (pair.debounce[i].ask < pair.debouncePolls) {
                  plogDebug(pair, `Ask L${i} debouncing ${pair.debounce[i].ask}/${pair.debouncePolls} drift=${(drift*100).toFixed(4)}% thresh=${(driftThreshold*100).toFixed(4)}% current=${fromPrice(askO.price, pair.quoteDecimals)} target=${fromPrice(askPrices[i], pair.quoteDecimals)}`);
                } else {
                  pair.debounce[i].ask = 0;
                  const tp = askPrices[i];
                  const localCrossAsk = askWouldCross(tp);
                  const onChainCrossAsk = !localCrossAsk && await wouldMatch(pair.market, Side.Sell, tp);
                  if (localCrossAsk || onChainCrossAsk) {
                    plogWarn(pair, `Ask L${i} edit skipped: target=${fromPrice(tp, pair.quoteDecimals)} current=${fromPrice(askO.price, pair.quoteDecimals)} ref=${ref.toFixed(2)} bestBid=${bestBid > 0n ? fromPrice(bestBid, pair.quoteDecimals) : 'none'} bestAsk=${bestAsk > 0n ? fromPrice(bestAsk, pair.quoteDecimals) : 'none'} reason=${localCrossAsk ? 'localCross' : 'onChainWouldMatch'} drift=${(drift*100).toFixed(4)}%`);
                  } else {
                    const newAmt = canReplenish ? pair.targetSizes[i] + askO.filled : 0n;
                    edits.push([pair.asks[i].id, tp, newAmt]);
                    if (bestAsk === 0n || tp < bestAsk) bestAsk = tp;
                    if (canReplenish) { pair.replenishFirstSeen[i].ask = 0; availableBase -= replenishBaseCost; }
                    reasons.push(`askL${i} ${fromPrice(askO.price, pair.quoteDecimals)}->${fromPrice(tp, pair.quoteDecimals)}${canReplenish ? '+replenish' : ''}`);
                  }
                }
              } else {
                pair.debounce[i].ask = 0;
                const tp = toPrice(ref * (1 + Math.pow(i + 2, pair.levelSpacing) * half), pair.quoteDecimals);
                const localCrossAskC = askWouldCross(tp);
                const onChainCrossAskC = !localCrossAskC && await wouldMatch(pair.market, Side.Sell, tp);
                if (localCrossAskC || onChainCrossAskC) {
                  plogWarn(pair, `Ask L${i} CROSSED edit skipped: target=${fromPrice(tp, pair.quoteDecimals)} current=${fromPrice(askO.price, pair.quoteDecimals)} ref=${ref.toFixed(2)} bestBid=${bestBid > 0n ? fromPrice(bestBid, pair.quoteDecimals) : 'none'} bestAsk=${bestAsk > 0n ? fromPrice(bestAsk, pair.quoteDecimals) : 'none'} reason=${localCrossAskC ? 'localCross' : 'onChainWouldMatch'}`);
                } else {
                  const newAmt = canReplenish ? pair.targetSizes[i] + askO.filled : 0n;
                  edits.push([pair.asks[i].id, tp, newAmt]);
                  if (bestAsk === 0n || tp < bestAsk) bestAsk = tp;
                  if (canReplenish) { pair.replenishFirstSeen[i].ask = 0; availableBase -= replenishBaseCost; }
                  reasons.push(`askL${i} ${fromPrice(askO.price, pair.quoteDecimals)}->${fromPrice(tp, pair.quoteDecimals)} CROSSED+margin${canReplenish ? '+replenish' : ''}`);
                }
              }
            } else {
              pair.debounce[i].ask = 0; // drift dropped below threshold, reset counter
              if (i === 0 && isDue && canReplenish) {
                edits.push([pair.asks[i].id, 0n, pair.targetSizes[i] + askO.filled]);
                pair.replenishFirstSeen[i].ask = 0;
                availableBase -= replenishBaseCost;
                reasons.push(`askL${i} replenish`);
              }
            }
          }
        }

        if (edits.length > 0) {
          try {
            const receipt = await editBatch(pair.market, edits);
            totalGasUsed += receipt.gasUsed;
            plog(pair, `Edit [${reasons.join(", ")}] ref=${ref.toFixed(2)} | ${fmtGas(receipt)}`);
            // Update cached order states so skip-read doesn't use stale prices
            for (const [id, newPrice, newAmt] of edits) {
              for (let i = 0; i < pair.numLevels; i++) {
                const slot = pair.bids[i].id === id ? i * 2 : pair.asks[i].id === id ? i * 2 + 1 : -1;
                if (slot >= 0 && pair.lastOrderStates[slot]) {
                  if (newPrice > 0n) pair.lastOrderStates[slot].price = newPrice;
                  if (newAmt > 0n) pair.lastOrderStates[slot].amount = newAmt;
                  break;
                }
              }
            }
          } catch (e) {
            if (e.message?.includes('EditWouldCross')) {
              const editDetails = edits.map(([id, p, a], idx) => {
                const r = reasons[idx] || '?';
                return `${r} (id=${id}, price=${p > 0n ? fromPrice(p, pair.quoteDecimals) : 'keep'}, amt=${a > 0n ? fromAmount(a, pair.baseDecimals) : 'keep'})`;
              }).join('; ');
              plogWarn(pair, `Edit reverted (EditWouldCross): [${editDetails}] ref=${ref.toFixed(2)} bestBid=${bestBid > 0n ? fromPrice(bestBid, pair.quoteDecimals) : 'none'} bestAsk=${bestAsk > 0n ? fromPrice(bestAsk, pair.quoteDecimals) : 'none'}`);
            } else {
              plogError(pair, `Edit failed: ${e.message}`);
            }
            // Force fresh read next poll — cached state may be stale
            pair.lastReadTs = 0;
          }
        }

        // ---- Phase 4: Create missing orders (with sizing guard) ----
        // Compute outstanding commitments across active orders
        let outstandingAskBase = 0; // total unfilled base across active asks
        let outstandingBidQuote = 0; // total unfilled quote across active bids
        for (let i = 0; i < pair.numLevels; i++) {
          const bidO = orderStates[i * 2];
          const askO = orderStates[i * 2 + 1];
          if (pair.asks[i].id && askO && askO.active) {
            outstandingAskBase += fromAmount(askO.amount - askO.filled, pair.baseDecimals);
          }
          if (pair.bids[i].id && bidO && bidO.active) {
            outstandingBidQuote += fromAmount(bidO.amount - bidO.filled, pair.baseDecimals) * fromPrice(bidO.price, pair.quoteDecimals);
          }
        }

        const minSizeFloat = fromAmount(pair.cfg.minSize, pair.baseDecimals);

        for (let i = 0; i < pair.numLevels; i++) {
          if (!pair.bids[i].id) {
            const sizeFloat = fromAmount(pair.targetSizes[i], pair.baseDecimals);
            const orderQuoteCost = sizeFloat * fromPrice(bidPrices[i], pair.quoteDecimals);
            const effectiveQuote = pair.initialQuoteBalance - pair.cumBidQuote + pair.cumAskQuote;
            const remainingQuote = effectiveQuote - outstandingBidQuote;
            let finalSize = pair.targetSizes[i];
            if (orderQuoteCost > remainingQuote) {
              const reducedBase = remainingQuote / fromPrice(bidPrices[i], pair.quoteDecimals);
              if (reducedBase < minSizeFloat) {
                plogWarn(pair, `Bid L${i} skipped: need ${orderQuoteCost.toFixed(2)} quote but only ${remainingQuote.toFixed(2)} remaining`);
                continue;
              }
              finalSize = toAmount(reducedBase, pair.baseDecimals);
              plog(pair, `Bid L${i} reduced: ${sizeFloat.toFixed(6)} -> ${reducedBase.toFixed(6)} (quote budget ${remainingQuote.toFixed(2)}/${pair.initialQuoteBalance})`);
            }
            try {
              const { orderId, receipt } = await createOrder(pair.market, Side.Buy, bidPrices[i], finalSize);
              pair.bids[i].id = orderId;
              pair.bids[i].hedged = 0n;
              pair.bids[i].fillWatermark = 0n;
              outstandingBidQuote += fromAmount(finalSize, pair.baseDecimals) * fromPrice(bidPrices[i], pair.quoteDecimals);
              pair.lastOrderStates[i * 2] = { active: true, price: bidPrices[i], amount: finalSize, filled: 0n };
              plog(pair, `Created bid L${i} #${orderId} @ ${fromPrice(bidPrices[i], pair.quoteDecimals)}, size=${fromAmount(finalSize, pair.baseDecimals)} | ${fmtGas(receipt)}`);
            } catch (e) {
              plogError(pair, `Bid L${i} create failed: ${e.message}`);
            }
          }
        }

        for (let i = 0; i < pair.numLevels; i++) {
          if (!pair.asks[i].id) {
            const sizeFloat = fromAmount(pair.targetSizes[i], pair.baseDecimals);
            const effectiveBase = pair.initialBaseBalance + pair.cumBidFills - pair.cumAskFills;
            const remainingBase = effectiveBase - outstandingAskBase;
            let finalSize = pair.targetSizes[i];
            if (sizeFloat > remainingBase) {
              if (remainingBase < minSizeFloat) {
                plogWarn(pair, `Ask L${i} skipped: need ${sizeFloat.toFixed(6)} base but only ${remainingBase.toFixed(6)} remaining`);
                continue;
              }
              finalSize = toAmount(remainingBase, pair.baseDecimals);
              plog(pair, `Ask L${i} reduced: ${sizeFloat.toFixed(6)} -> ${remainingBase.toFixed(6)} (base budget ${remainingBase.toFixed(6)}/${pair.initialBaseBalance})`);
            }
            try {
              const { orderId, receipt } = await createOrder(pair.market, Side.Sell, askPrices[i], finalSize);
              pair.asks[i].id = orderId;
              pair.asks[i].hedged = 0n;
              pair.asks[i].fillWatermark = 0n;
              outstandingAskBase += fromAmount(finalSize, pair.baseDecimals);
              pair.lastOrderStates[i * 2 + 1] = { active: true, price: askPrices[i], amount: finalSize, filled: 0n };
              plog(pair, `Created ask L${i} #${orderId} @ ${fromPrice(askPrices[i], pair.quoteDecimals)}, size=${fromAmount(finalSize, pair.baseDecimals)} | ${fmtGas(receipt)}`);
            } catch (e) {
              plogError(pair, `Ask L${i} create failed: ${e.message}`);
            }
          }
        }
      } catch (e) {
        plogError(pair, `Error: ${e.stack || e.message}`);
      }
    }

    // Refresh gas price periodically
    if (Date.now() - gasPriceTs > GAS_PRICE_REFRESH_MS) await refreshUsdPerGas();

    // Periodic stats (global, aggregate across pairs)
    if (Date.now() - statsTs > STATS_LOG_MS) {
      if (totalGasUsed > 0n) {
        const elapsed = (Date.now() - gasStart) / 1000;
        const gasPerDay = Number(totalGasUsed) / elapsed * 86400;
        const usdPerDay = gasPerDay * usdPerGas;
        log(`Stats: ${Number(totalGasUsed).toLocaleString()} gas in ${(elapsed/60).toFixed(1)}min | ${(gasPerDay/1e6).toFixed(1)}M gas/day | $${usdPerDay.toFixed(2)}/day | gasPrice=${(usdPerGas * 1e6).toFixed(4)} $/Mgas`);
      }
      // Per-pair delta tracking
      for (const pair of config.pairs) {
        const unhedgedDelta = (pair.cumBidFills - pair.cumHedgeSells) - (pair.cumAskFills - pair.cumHedgeBuys);
        const totalPositionDelta = pair.initialBaseBalance - pair.initialLighterShort + unhedgedDelta;
        plog(pair, `Delta: bidFills=${pair.cumBidFills.toFixed(6)} askFills=${pair.cumAskFills.toFixed(6)} hedgeSells=${pair.cumHedgeSells.toFixed(6)} hedgeBuys=${pair.cumHedgeBuys.toFixed(6)} | unhedged=${unhedgedDelta.toFixed(6)} totalPosition=${totalPositionDelta.toFixed(6)}`);
        if (Math.abs(unhedgedDelta) > pair.maxDeltaDrift) {
          plogWarn(pair, `|unhedgedDelta| ${Math.abs(unhedgedDelta).toFixed(6)} exceeds maxDeltaDrift ${pair.maxDeltaDrift}`);
        }
      }
      saveState(config.pairs);
      statsTs = Date.now();
    }

    await sleep(POLL_INTERVAL_S * 1000);
  }
}

process.on("unhandledRejection", (e) => {
  logger.fatal(`Unhandled rejection: ${e?.stack || e}`);
  process.exit(1);
});

main().catch((e) => {
  logger.fatal(`Fatal: ${e.stack || e.message}`);
  process.exit(1);
});
