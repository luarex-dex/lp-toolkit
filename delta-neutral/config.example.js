const tokens = {
  'USDC': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'WETH': '0x4200000000000000000000000000000000000006',
};

export default {
  pairs: [
    {
      name: "WETH-USDC",
      baseToken: tokens['WETH'],
      quoteToken: tokens['USDC'],
      baseDecimals: 18,
      quoteDecimals: 6,
      cex: 'binance',
      cexSymbol: "ETHUSDC",
      lighterMarketIndex: 0,
      lighterBaseScale: 10000,
      lighterPriceScale: 100,
      pollIntervalS: 5,
      debouncePolls: 3,
      safetyFactor: 2,
      dexRebate: -0.0002,
      minSpread: 0.0008,
      volRefreshMinutes: 30,
      spreadIntervalS: 10,
      volLookbackDays: 7,
      requoteThreshold: 2.0,
      level0RequoteFactor: 1.0,
      numLevels: 6,
      levelSizes: [0.03, 0.04, 0.06, 0.08, 0.1, 0.15],
      levelSpacing: 1.8,
      updateDecay: 30,
      initialBaseBalance: 1.0,       // base token allocated to this pair
      initialQuoteBalance: 2500,     // quote token allocated to this pair
      initialLighterShort: 0.5,      // initial short on Lighter (base units)
      maxDeltaDrift: 0.1,            // warn if |unhedged delta| exceeds this
    },
  ],
};
