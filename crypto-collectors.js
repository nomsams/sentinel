/* Keyless, open-CORS crypto collectors. Every feed is independent and keeps its last good value. */
(function attachSentinelCrypto(global) {
  "use strict";

  const REQUEST_TIMEOUT_MS = 12000;
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  // A brief outage of the first provider keeps its value this long before a backup replaces it,
  // so one rate-limited request does not make the numbers jump between providers.
  const BACKUP_GRACE_MS = 10 * MINUTE;
  const COIN_COUNT = 50;
  const TREND_POINTS = 42;
  const HISTORY_DAYS = 350;

  function number(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function positive(value, label) {
    const parsed = number(value);
    if (parsed === null || parsed <= 0) throw new Error(`${label} is missing`);
    return parsed;
  }

  function percentChange(current, earlier) {
    return number(current) !== null && number(earlier) > 0 ? (current / earlier - 1) * 100 : null;
  }

  function thin(values, count) {
    const clean = (values || []).map(number).filter(value => value !== null);
    if (clean.length <= count) return clean;
    return Array.from({ length: count }, (_, index) => clean[Math.round(index * (clean.length - 1) / (count - 1))]);
  }

  // Stablecoins and tokenised cash funds barely move, so they would only add noise to breadth.
  function isPegged(coin) {
    return coin.price > 0.9 && coin.price < 1.3
      && coin.change24h !== null && Math.abs(coin.change24h) <= 0.6
      && coin.change7d !== null && Math.abs(coin.change7d) <= 0.7;
  }

  function finishCoins(rows) {
    const coins = rows.filter(coin => coin.name && coin.symbol && coin.price > 0 && coin.marketCap > 0)
      .map(coin => ({ ...coin, pegged: isPegged(coin) }));
    if (coins.length < 20) throw new Error(`only ${coins.length} usable coins returned`);
    return coins;
  }

  function parseCoinGeckoCoins(json) {
    if (!Array.isArray(json)) throw new Error("no coin list returned");
    return finishCoins(json.map((item, index) => ({
      rank: number(item.market_cap_rank) ?? index + 1,
      name: item.name, symbol: String(item.symbol || "").toUpperCase(),
      price: number(item.current_price), marketCap: number(item.market_cap), volume: number(item.total_volume),
      change1h: number(item.price_change_percentage_1h_in_currency),
      change24h: number(item.price_change_percentage_24h_in_currency ?? item.price_change_percentage_24h),
      change7d: number(item.price_change_percentage_7d_in_currency),
      trend: thin(item.sparkline_in_7d?.price, TREND_POINTS),
      url: `https://www.coingecko.com/en/coins/${encodeURIComponent(item.id)}`
    })));
  }

  function parseCoinPaprikaCoins(json) {
    if (!Array.isArray(json)) throw new Error("no coin list returned");
    return finishCoins(json.map((item, index) => {
      const quote = item.quotes?.USD || {};
      return {
        rank: number(item.rank) ?? index + 1, name: item.name, symbol: String(item.symbol || "").toUpperCase(),
        price: number(quote.price), marketCap: number(quote.market_cap), volume: number(quote.volume_24h),
        change1h: number(quote.percent_change_1h), change24h: number(quote.percent_change_24h), change7d: number(quote.percent_change_7d),
        trend: [], url: `https://coinpaprika.com/coin/${encodeURIComponent(item.id)}/`
      };
    }));
  }

  function parseCoinGeckoGlobal(json) {
    const data = json?.data || {};
    return {
      marketCap: positive(data.total_market_cap?.usd, "total market cap"), volume: number(data.total_volume?.usd),
      // CoinGecko's aggregate change has contradicted its own coin list, so it is not shown.
      change24h: null,
      btcDominance: positive(data.market_cap_percentage?.btc, "Bitcoin dominance"), ethDominance: number(data.market_cap_percentage?.eth)
    };
  }

  function parseCoinPaprikaGlobal(json) {
    return {
      marketCap: positive(json?.market_cap_usd, "total market cap"), volume: number(json.volume_24h_usd),
      change24h: number(json.market_cap_change_24h),
      btcDominance: positive(json.bitcoin_dominance_percentage, "Bitcoin dominance"), ethDominance: null
    };
  }

  function parseSentiment(json) {
    const history = (json?.data || []).map(item => ({
      x: number(item.timestamp) * 1000, y: number(item.value), rating: String(item.value_classification || "")
    })).filter(item => item.x > 0 && item.y !== null).sort((a, b) => a.x - b.x);
    if (!history.length) throw new Error("no sentiment readings returned");
    const latest = history[history.length - 1];
    const before = days => history.find(item => latest.x - item.x <= days * DAY && latest.x - item.x > (days - 1) * DAY)?.y ?? null;
    return { value: latest.y, label: latest.rating, date: new Date(latest.x).toISOString(), week: before(7), month: before(30), history };
  }

  function finishHistory(points) {
    const history = points.filter(point => point.x > 0 && point.y > 0).sort((a, b) => a.x - b.x).slice(-HISTORY_DAYS);
    if (history.length < 30) throw new Error(`only ${history.length} daily prices returned`);
    return history;
  }

  function parseCoinbaseHistory(json) {
    if (!Array.isArray(json)) throw new Error("no daily prices returned");
    return finishHistory(json.map(row => ({ x: number(row?.[0]) * 1000, y: number(row?.[4]) })));
  }

  function parseKrakenHistory(json) {
    if (json?.error?.length) throw new Error(String(json.error[0]));
    const rows = Object.entries(json?.result || {}).find(([key]) => key !== "last")?.[1] || [];
    return finishHistory(rows.map(row => ({ x: number(row[0]) * 1000, y: number(row[4]) })));
  }

  function funding(rate, intervalHours) {
    const value = number(rate);
    if (value === null || !(intervalHours > 0)) throw new Error("funding rate is missing");
    return { ratePercent: value * 100, intervalHours, annualPercent: value * 100 * (24 / intervalHours) * 365 };
  }

  function parseStablecoins(json) {
    const totals = { now: 0, day: 0, week: 0, month: 0 };
    const dollarValue = (asset, field) => {
      const amount = number(asset[field]?.[asset.pegType]);
      const price = asset.pegType === "peggedUSD" ? 1 : number(asset.price);
      return amount !== null && price !== null ? amount * price : 0;
    };
    const assets = (json?.peggedAssets || []).map(asset => ({ symbol: asset.symbol, value: dollarValue(asset, "circulating"), asset }));
    assets.forEach(({ asset, value }) => {
      totals.now += value;
      totals.day += dollarValue(asset, "circulatingPrevDay");
      totals.week += dollarValue(asset, "circulatingPrevWeek");
      totals.month += dollarValue(asset, "circulatingPrevMonth");
    });
    const supply = positive(totals.now, "stablecoin supply");
    return {
      supply, change7d: percentChange(supply, totals.week), change30d: percentChange(supply, totals.month),
      largest: assets.sort((a, b) => b.value - a.value).slice(0, 3).map(({ symbol, value }) => ({ symbol, value }))
    };
  }

  function parseTvl(json) {
    const rows = (Array.isArray(json) ? json : []).map(row => ({ date: number(row.date), tvl: number(row.tvl) })).filter(row => row.date && row.tvl > 0);
    const latest = rows[rows.length - 1];
    if (!latest) throw new Error("no locked-value readings returned");
    const before = days => rows.filter(row => row.date <= latest.date - days * DAY / 1000).pop()?.tvl;
    return { value: latest.tvl, date: new Date(latest.date * 1000).toISOString(), change7d: percentChange(latest.tvl, before(7)), change30d: percentChange(latest.tvl, before(30)) };
  }

  const route = (provider, url, link, parse) => ({ provider, url, link, parse });
  const FEEDS = {
    coins: { label: "Coin prices", maxAge: 0, routes: [
      route("CoinGecko", `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${COIN_COUNT}&page=1&sparkline=true&price_change_percentage=1h,24h,7d`, "https://www.coingecko.com/", parseCoinGeckoCoins),
      route("CoinPaprika", `https://api.coinpaprika.com/v1/tickers?limit=${COIN_COUNT}`, "https://coinpaprika.com/", parseCoinPaprikaCoins)
    ] },
    global: { label: "Market totals", maxAge: 0, routes: [
      route("CoinPaprika", "https://api.coinpaprika.com/v1/global", "https://coinpaprika.com/", parseCoinPaprikaGlobal),
      route("CoinGecko", "https://api.coingecko.com/api/v3/global", "https://www.coingecko.com/en/charts", parseCoinGeckoGlobal)
    ] },
    funding: { label: "Bitcoin funding", maxAge: 0, routes: [
      route("Binance", "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT", "https://www.binance.com/en/futures/funding-history/perpetual/real-time-funding-rate", json => funding(json?.lastFundingRate, 8)),
      route("Bybit", "https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT", "https://www.bybit.com/en/announcement-info/fund-rate/", json => {
        const ticker = json?.result?.list?.[0];
        return funding(ticker?.fundingRate, number(ticker?.fundingIntervalHour) || 8);
      }),
      route("OKX", "https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP", "https://www.okx.com/trade-market/funding/swap", json => {
        const row = json?.data?.[0];
        return funding(row?.fundingRate, (number(row?.nextFundingTime) - number(row?.fundingTime)) / HOUR || 8);
      })
    ] },
    fees: { label: "Bitcoin fees", maxAge: 0, routes: [
      route("mempool.space", "https://mempool.space/api/v1/fees/recommended", "https://mempool.space/", json => ({ fast: positive(json?.fastestFee, "fee estimate"), hour: number(json.hourFee) })),
      route("Blockstream", "https://blockstream.info/api/fee-estimates", "https://blockstream.info/", json => ({ fast: positive(json?.["1"], "fee estimate"), hour: number(json["6"]) }))
    ] },
    history: { label: "Bitcoin history", maxAge: HOUR, routes: [
      route("Coinbase", "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400", "https://www.coinbase.com/price/bitcoin", parseCoinbaseHistory),
      route("Kraken", "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1440", "https://www.kraken.com/prices/bitcoin", parseKrakenHistory)
    ] },
    sentiment: { label: "Crypto sentiment", maxAge: HOUR, routes: [
      route("Alternative.me", "https://api.alternative.me/fng/?limit=90", "https://alternative.me/crypto/fear-and-greed-index/", parseSentiment)
    ] },
    stablecoins: { label: "Stablecoin supply", maxAge: HOUR, routes: [
      route("DefiLlama", "https://stablecoins.llama.fi/stablecoins?includePrices=true", "https://defillama.com/stablecoins", parseStablecoins)
    ] },
    tvl: { label: "DeFi locked value", maxAge: HOUR, routes: [
      route("DefiLlama", "https://api.llama.fi/v2/historicalChainTvl", "https://defillama.com/", parseTvl)
    ] }
  };

  async function fetchJSON(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      throw error.name === "AbortError" ? new Error("timeout") : error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function loadFeed(definition, previous, { force, now }) {
    const age = previous?.data ? now - Date.parse(previous.updatedAt) : Infinity;
    if (!force && age >= 0 && age < definition.maxAge) return { ...previous, status: "live", error: null };
    const failures = [];
    for (const [index, candidate] of definition.routes.entries()) {
      if (index > 0 && previous?.provider === definition.routes[0].provider && age < BACKUP_GRACE_MS) break;
      try {
        const data = candidate.parse(await fetchJSON(candidate.url));
        return { data, provider: candidate.provider, link: candidate.link, updatedAt: new Date(now).toISOString(), status: "live", error: null };
      } catch (error) {
        failures.push(`${candidate.provider}: ${error.message}`);
      }
    }
    const error = failures.join("; ");
    return previous?.data ? { ...previous, status: "saved", error } : { data: null, provider: null, link: definition.routes[0].link, updatedAt: null, status: "unavailable", error };
  }

  function summarize(feeds) {
    const coins = (feeds.coins.data || []).filter(coin => !coin.pegged && coin.change24h !== null);
    return { breadth: coins.length ? { rising: coins.filter(coin => coin.change24h > 0).length, total: coins.length } : null };
  }

  async function collect(previous, progress = () => {}, { force = false, now = Date.now() } = {}) {
    const keys = Object.keys(FEEDS);
    let finished = 0;
    progress("fetching", 0, keys.length, "Refreshing crypto feeds…");
    const loaded = await Promise.all(keys.map(async key => {
      const feed = await loadFeed(FEEDS[key], previous?.feeds?.[key], { force, now });
      finished += 1;
      progress("fetching", finished, keys.length, "Refreshing crypto feeds…");
      return [key, { ...feed, label: FEEDS[key].label }];
    }));
    const feeds = Object.fromEntries(loaded);
    const failures = loaded.filter(([, feed]) => feed.status !== "live").map(([key, feed]) => ({ key, label: feed.label, message: feed.error }));
    if (failures.length === keys.length) throw new Error(`No crypto feed could be reached (${failures[0].message}).`);
    const payload = {
      source: { fetchedAt: new Date(now).toISOString(), feedCount: keys.length, liveCount: keys.length - failures.length, failures },
      feeds, ...summarize(feeds)
    };
    try {
      if (!global.SentinelBrowser?.store) throw new Error("IndexedDB helper is unavailable.");
      await global.SentinelBrowser.store.put("crypto", payload);
    } catch (error) {
      payload.source.storageWarning = error.message;
    }
    return payload;
  }

  global.SentinelCrypto = { collect, feedKeys: Object.keys(FEEDS) };
})(globalThis);
