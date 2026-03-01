# LuaRex Delta-Neutral LP Script

> **BETA** — This script is under active development. Expect frequent changes and improvements.
>
> The underlying smart contracts have not yet been formally audited. Use at your own risk and avoid depositing more than you can afford to lose.

Automated market-making bot for [LuaRex](https://luarex.com) orderbooks on Base. Places and manages multi-level limit orders on-chain while hedging exposure on a perpetual exchange to stay delta-neutral.

## How it works

1. Fetches mid-price from a CEX feed
2. Computes volatility-adjusted spreads and posts bid/ask limit orders directly on the LuaRex orderbook
3. Monitors fills and hedges on a perpetual exchange to maintain a delta-neutral position
4. Requotes when price moves beyond a configurable threshold

## Setup

```bash
npm install
cp .env.example .env      # fill in your keys and addresses
cp config.example.js config.js  # configure your pairs
```

## Usage

```bash
node main.js            # resume from saved state
node main.js --fresh    # cancel all existing orders and start clean
```

Set `DEV_MODE=true` in `.env` to simulate hedges without sending real orders to the perpetual exchange.

## Configuration

All pair parameters (spread, levels, sizes, thresholds) are set in `config.js`. See `config.example.js` for a documented reference.

## Requirements

- Node.js >= 18
- A funded LuaRex vault on Base
- Perpetual exchange API credentials
