/* Economy and internet-activity feeds: twice-daily snapshots plus official APIs that allow browser reads. */
(function attachSentinelInsights(global) {
  "use strict";

  const { route, number } = global.SentinelFeeds;
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const CFTC = "https://publicreporting.cftc.gov/resource/";
  const FISCAL = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/";
  const WIKIMEDIA = "https://wikimedia.org/api/rest_v1/metrics/pageviews/";
  // Hedge funds are "leveraged funds" in the financial report and "managed money" in the commodity report.
  const FINANCIAL = [ ["13874A", "S&P 500", "Stocks"], ["209742", "Nasdaq 100", "Stocks"], ["239742", "Russell 2000", "Stocks"], ["1170E1", "VIX", "Stocks"],
    ["042601", "2-year Treasury", "Bonds"], ["044601", "5-year Treasury", "Bonds"], ["043602", "10-year Treasury", "Bonds"], ["020601", "30-year Treasury", "Bonds"],
    ["098662", "US dollar index", "Currencies"], ["099741", "Euro", "Currencies"], ["096742", "British pound", "Currencies"], ["097741", "Japanese yen", "Currencies"],
    ["133741", "Bitcoin", "Crypto"], ["146021", "Ether", "Crypto"] ];
  const COMMODITY = [ ["067651", "Crude oil WTI", "Energy"], ["023651", "Natural gas", "Energy"], ["088691", "Gold", "Metals"], ["084691", "Silver", "Metals"], ["085692", "Copper", "Metals"],
    ["002602", "Corn", "Farm goods"], ["001602", "Wheat", "Farm goods"], ["005602", "Soybeans", "Farm goods"], ["083731", "Coffee", "Farm goods"], ["073732", "Cocoa", "Farm goods"], ["080732", "Sugar", "Farm goods"] ];
  const GROUPS = ["Stocks", "Bonds", "Currencies", "Crypto", "Energy", "Metals", "Farm goods"];
  const isoDay = time => new Date(time).toISOString().slice(0, 10);

  function positionsURL(resource, markets, long, short, now) {
    return `${CFTC}${resource}.json?${new URLSearchParams({
      $select: `cftc_contract_market_code as code,report_date_as_yyyy_mm_dd as date,open_interest_all as total,${long} as long,${short} as short`,
      $where: `cftc_contract_market_code in(${markets.map(([code]) => `'${code}'`).join(",")}) AND report_date_as_yyyy_mm_dd >= '${isoDay(now - 372 * DAY)}T00:00:00'`,
      $order: "report_date_as_yyyy_mm_dd", $limit: "5000"
    })}`;
  }

  function parsePositions([financial, commodity]) {
    const markets = [[FINANCIAL, financial], [COMMODITY, commodity]].flatMap(([definitions, rows]) => definitions.map(([code, name, group]) => {
      const history = (Array.isArray(rows) ? rows : []).filter(row => row.code === code)
        .map(row => ({ date: String(row.date).slice(0, 10), total: number(row.total), net: number(row.long) === null || number(row.short) === null ? null : row.long - row.short }))
        .filter(row => row.net !== null && row.total > 0);
      const latest = history[history.length - 1];
      if (!latest) return null;
      // Holiday weeks shift the report date, so compare by date rather than by row.
      const earlier = history.filter(row => Date.parse(latest.date) - Date.parse(row.date) >= 5 * DAY).pop();
      const nets = history.map(row => row.net);
      const low = Math.min(...nets), high = Math.max(...nets);
      return {
        name, group, date: latest.date, net: latest.net, change: earlier ? latest.net - earlier.net : null, comparedWith: earlier?.date || null,
        share: latest.net / latest.total * 100, low, high, rangePosition: history.length >= 20 && high > low ? (latest.net - low) / (high - low) * 100 : null
      };
    })).filter(Boolean);
    if (markets.length < 10) throw new Error(`only ${markets.length} markets returned`);
    return { date: markets.map(market => market.date).sort().pop(), markets: markets.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group)) };
  }

  function parseDebt(json) {
    const points = (json?.data || []).map(row => ({ date: row.record_date, total: number(row.tot_pub_debt_out_amt), public: number(row.debt_held_public_amt) })).filter(row => row.total > 0);
    const latest = points[points.length - 1];
    if (points.length < 20) throw new Error("too few debt records returned");
    const yearAgo = points.filter(row => Date.parse(latest.date) - Date.parse(row.date) >= 364 * DAY).pop() || points[0];
    const days = (Date.parse(latest.date) - Date.parse(yearAgo.date)) / DAY;
    return { ...latest, yearAgo, days, added: latest.total - yearAgo.total, points: points.map(row => ({ x: Date.parse(row.date), y: row.total / 1e12 })) };
  }

  function parseInterest(json) {
    const row = json?.data?.[0];
    const rate = number(row?.avg_interest_rate_amt);
    if (!(rate > 0)) throw new Error("average interest rate is missing");
    return { rate, date: row.record_date };
  }

  function parseSnapshot(json) {
    if (!json?.feeds || !Object.keys(json.feeds).length) throw new Error("the snapshot is empty");
    return json.feeds;
  }

  function parseDaily(rows, date, value) {
    const points = (rows || []).map(row => ({ x: Date.parse(date(row)), y: number(value(row)) })).filter(point => point.x > 0 && point.y > 0);
    if (points.length < 7) throw new Error("too few daily totals returned");
    return points;
  }

  function parseTopArticles(json) {
    const day = json?.items?.[0];
    // Leaves out navigation pages and titles inflated by mistyped addresses.
    const articles = (day?.articles || []).filter(item => !/^(Main_Page|Wikipedia$|[A-Z][a-z]+(_talk)?:(?!_)|\.|XXX)/.test(item.article)).slice(0, 10)
      .map(item => ({ title: item.article.replace(/_/g, " "), views: item.views, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.article)}` }));
    if (!articles.length) throw new Error("no article views returned");
    return { date: `${day.year}-${day.month}-${day.day}`, articles };
  }

  const ECONOMY = {
    snapshot: { label: "Economic data", maxAge: 10 * MINUTE, routes: [route("FRED and TreasuryDirect", "./data/economy.json", "https://fred.stlouisfed.org/", parseSnapshot)] },
    positions: { label: "Trader positions", maxAge: 6 * HOUR, routes: now => [route("CFTC", [
      positionsURL("gpe5-46if", FINANCIAL, "lev_money_positions_long", "lev_money_positions_short", now),
      positionsURL("72hh-3qpy", COMMODITY, "m_money_positions_long_all", "m_money_positions_short_all", now)
    ], "https://www.cftc.gov/MarketReports/CommitmentsofTraders/index.htm", parsePositions)] },
    debt: { label: "US debt", maxAge: 6 * HOUR, routes: now => [route("US Treasury", `${FISCAL}debt_to_penny?${new URLSearchParams({
      fields: "record_date,tot_pub_debt_out_amt,debt_held_public_amt", filter: `record_date:gte:${isoDay(now - 375 * DAY)}`, sort: "record_date", "page[size]": "400"
    })}`, "https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/", parseDebt)] },
    interest: { label: "US debt interest rate", maxAge: 24 * HOUR, routes: [route("US Treasury", `${FISCAL}avg_interest_rates?${new URLSearchParams({
      filter: "security_desc:eq:Total Interest-bearing Debt", sort: "-record_date", "page[size]": "1"
    })}`, "https://fiscaldata.treasury.gov/datasets/average-interest-rates-treasury-securities/", parseInterest)] }
  };

  const topArticlesRoute = time => route("Wikipedia", `${WIKIMEDIA}top/en.wikipedia/all-access/${isoDay(time).replace(/-/g, "/")}`, "https://pageviews.wmcloud.org/topviews/", parseTopArticles);
  const INTERNET = {
    snapshot: { label: "Steam, GitHub, Google Trends and site ranks", maxAge: 10 * MINUTE, routes: [route("Sentinel snapshot", "./data/internet.json", "https://github.com/nomsams/sentinel", parseSnapshot)] },
    npm: { label: "npm downloads", maxAge: 6 * HOUR, routes: [route("npm", "https://api.npmjs.org/downloads/range/last-month", "https://www.npmjs.com/", json => parseDaily(json?.downloads, row => row.day, row => row.downloads))] },
    wikipedia: { label: "Wikipedia page views", maxAge: 6 * HOUR, routes: now => [route("Wikipedia", `${WIKIMEDIA}aggregate/all-projects/all-access/user/daily/${isoDay(now - 32 * DAY).replace(/-/g, "")}/${isoDay(now).replace(/-/g, "")}`, "https://stats.wikimedia.org/",
      json => parseDaily(json?.items, row => row.timestamp.replace(/^(\d{4})(\d\d)(\d\d).*/, "$1-$2-$3"), row => row.views))] },
    // Yesterday's list appears during the morning, so the day before is the backup.
    articles: { label: "Most read on Wikipedia", maxAge: 6 * HOUR, routes: now => [topArticlesRoute(now - DAY), topArticlesRoute(now - 2 * DAY)] }
  };

  const collector = (key, definitions, message) => (previous, progress, options = {}) => global.SentinelFeeds.collect(key, definitions, previous, progress, { ...options, message });
  global.SentinelInsights = {
    economy: collector("economy", ECONOMY, "Refreshing economy feeds…"),
    internet: collector("internet", INTERNET, "Refreshing internet activity feeds…")
  };
})(globalThis);
