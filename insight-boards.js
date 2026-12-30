/* Boards for economy and internet-activity feeds. Each builder returns markup plus a bind step. */
(function attachSentinelBoards(global) {
  "use strict";

  const DAY = 24 * 60 * 60 * 1000;
  const STALE_AFTER = 2 * DAY;
  const has = value => value !== null && value !== undefined && Number.isFinite(Number(value));
  const compact = (value, digits = 1) => has(value) ? new Intl.NumberFormat("en-US", { notation: "compact", minimumFractionDigits: 0, maximumFractionDigits: digits }).format(value) : "—";
  const whole = value => has(value) ? Number(value).toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—";
  const signedWith = format => value => !has(value) ? "—" : `${value > 0 ? "+" : value < 0 ? "−" : ""}${format(Math.abs(value))}`;
  const signedWhole = signedWith(whole);

  /** One part of a twice-daily snapshot, in the same shape as a live feed and dated by its own fetch. */
  function part(payload, name, provider) {
    const snapshot = payload.feeds.snapshot;
    const data = snapshot.data?.[name] || null;
    if (!data) return { data: null, provider, link: snapshot.link, label: name, updatedAt: null, status: "unavailable", error: snapshot.error || "The scheduled update has not delivered this feed yet." };
    const stale = Date.now() - Date.parse(data.fetchedAt) > STALE_AFTER;
    return { data, provider, link: data.url, label: name, updatedAt: data.fetchedAt, status: stale ? "saved" : "live", error: stale ? "the twice-daily update has not refreshed it since" : null };
  }

  const pointsOf = feed => (feed.data?.points || []).map(([date, value]) => ({ x: Date.parse(date), y: value }));

  function chartPanel(title, id) {
    return `<section class="macro-panel"><h3>${title}</h3><div class="board-chart" data-chart="${id}"></div></section>`;
  }

  function listPanel(ui, title, note, rows, empty = "This feed is unavailable right now.") {
    const body = rows.map(row => {
      const tone = row.tone ? ` ${row.tone}` : "";
      const name = row.url ? `<a class="board-link" href="${ui.escapeHTML(row.url)}" target="_blank" rel="noopener noreferrer">${ui.escapeHTML(row.name)}</a>` : ui.escapeHTML(row.name);
      return `<div class="futures-row"${row.title ? ` title="${ui.escapeHTML(row.title)}"` : ""}><div><div class="futures-name">${name}</div><div class="futures-symbol">${ui.escapeHTML(row.detail || "")}</div></div>
        <div class="futures-numbers"><div class="futures-price">${ui.escapeHTML(row.value)}</div><div class="futures-change${tone}">${ui.escapeHTML(row.change || "")}</div></div></div>`;
    }).join("");
    return `<section class="macro-panel"><h3>${ui.escapeHTML(title)}</h3>${note ? `<p class="board-note">${ui.escapeHTML(note)}</p>` : ""}<div class="board-list">${body || `<div class="board-chart-empty">${ui.escapeHTML(empty)}</div>`}</div></section>`;
  }

  function footer(ui, feeds) {
    const problems = feeds.filter(feed => feed.status !== "live").map(feed => feed.label);
    // The oldest feed sets the date, so a board that cannot refresh never looks current.
    const oldest = feeds.map(feed => feed.updatedAt).filter(Boolean).sort()[0];
    const updated = oldest ? `Updated ${new Date(oldest).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : "No data yet";
    const links = [...new Map(feeds.filter(feed => feed.provider).map(feed => [feed.provider, feed.link])).entries()];
    return `<div class="insider-source"><span>${ui.escapeHTML(updated)}${problems.length ? ` · not updated: ${ui.escapeHTML(problems.join(", "))}` : ""}</span><span>Data provided by ${links.map(([name, link]) => `<a href="${ui.escapeHTML(link)}" target="_blank" rel="noopener noreferrer">${ui.escapeHTML(name)} ↗</a>`).join(" · ")}</span></div>`;
  }

  const toolbar = (source, extra = "") => `<div class="data-toolbar"><span class="toolbar-spacer"></span><button class="data-export-button" type="button" data-live-refresh="${source}">Refresh</button>${extra}</div>`;

  // ---------------------------------------------------------------- Market stress and jobs
  function stress(payload, ui) {
    const read = (name, label) => ({ ...part(payload, name, "FRED"), label });
    const feeds = {
      vix: read("vix", "Stock volatility"), highYield: read("highYieldSpread", "Risky company bond spread"), investment: read("investmentGradeSpread", "Safe company bond spread"),
      conditions: read("financialConditions", "Financial conditions"), claims: read("initialClaims", "New jobless claims"), continuing: read("continuingClaims", "People on jobless benefits"),
      unemployment: read("unemploymentRate", "US unemployment rate"), payrolls: read("payrolls", "US jobs added"), openings: read("jobOpenings", "US job openings"),
      recession: read("recessionIndicator", "Recession signal"), sentiment: read("consumerSentiment", "Consumer sentiment"), gas: read("gasPrice", "US petrol price")
    };
    const stats = feed => {
      const points = feed.data?.points;
      if (!points?.length) return null;
      const [date, value] = points[points.length - 1];
      const before = days => points.filter(([day]) => Date.parse(date) - Date.parse(day) >= days * DAY).pop()?.[1] ?? null;
      const year = points.filter(([day]) => Date.parse(date) - Date.parse(day) <= 366 * DAY).map(([, number]) => number);
      return { date, value, month: before(28), year: before(364), low: Math.min(...year), high: Math.max(...year), previous: points[points.length - 2]?.[1] ?? null };
    };
    const claimPoints = feeds.claims.data?.points || [];
    const claimAverage = claimPoints.length >= 4 ? claimPoints.slice(-4).reduce((sum, [, value]) => sum + value, 0) / 4 : null;
    const latest = feed => stats(feed)?.value ?? null;
    const lights = [
      ["VIX at 25 or more", latest(feeds.vix), value => value >= 25],
      ["Risky bond spread at 5 points or more", latest(feeds.highYield), value => value >= 5],
      ["Financial conditions tighter than average", latest(feeds.conditions), value => value > 0],
      ["New jobless claims averaging 300,000 or more", claimAverage, value => value >= 300000],
      ["Recession signal at 0.50 or more", latest(feeds.recession), value => value >= 0.5]
    ].filter(([, value]) => has(value)).map(([label, value, test]) => ({ label, on: test(value) }));
    const on = lights.filter(light => light.on);
    const verdict = !lights.length ? "Warning lights: waiting for data" : `Warning lights: ${on.length} of ${lights.length} on${on.length ? ` · ${on.map(light => light.label).join(" · ")}` : ""}`;

    const tile = (feed, format, { meta, tone = () => "", note, change = signedWith(format) }) => ui.feedTile(feed, feed.label, () => {
      const data = stats(feed);
      return {
        value: format(data.value), tone: tone(data.value), meta: meta ? meta(data) : `${change(data.month === null ? null : data.value - data.month)} in a month`,
        detail: `Latest: ${format(data.value)} (${ui.formatMacroDate(data.date)})\nA month earlier: ${format(data.month)}\nA year earlier: ${format(data.year)}\nLowest and highest in a year: ${format(data.low)} to ${format(data.high)}\n${note}`
      };
    });
    const fixed = (digits, suffix = "") => value => has(value) ? `${Number(value).toFixed(digits)}${suffix}` : "—";
    const alarm = limit => value => value >= limit ? "negative" : "";
    const payrollFormat = value => has(value) ? `${compact(value * 1000)}` : "—";
    const tiles = [
      tile(feeds.vix, fixed(1), { tone: alarm(25), note: "The VIX: how much movement options traders expect in US stocks." }),
      tile(feeds.highYield, fixed(2, " pts"), { tone: alarm(5), note: "Extra yearly interest risky companies pay above US government bonds. ICE BofA index." }),
      tile(feeds.investment, fixed(2, " pts"), { note: "Extra yearly interest financially strong companies pay above US government bonds. ICE BofA index." }),
      tile(feeds.conditions, fixed(2), { tone: alarm(0.0001), meta: data => data.value > 0 ? "Tighter than average" : "Looser than average", note: "Chicago Fed index of credit and funding. Zero is the long-run average." }),
      tile(feeds.claims, whole, { tone: alarm(300000), note: `Four-week average: ${whole(claimAverage)}. People who applied for US jobless benefits during the week.` }),
      tile(feeds.continuing, value => compact(value, 2), { note: "People still receiving US jobless benefits." }),
      tile(feeds.unemployment, fixed(1, "%"), { note: "Share of the US workforce without a job." }),
      ui.feedTile(feeds.payrolls, feeds.payrolls.label, () => {
        const points = feeds.payrolls.data.points;
        const changes = points.slice(1).map(([, value], index) => (value - points[index][1]) * 1000);
        const last = changes[changes.length - 1];
        const average = changes.slice(-3).reduce((sum, value) => sum + value, 0) / Math.min(3, changes.length);
        return {
          value: signedWhole(last), tone: last < 0 ? "negative" : "", meta: `Month of ${ui.formatMacroDate(points[points.length - 1][0]).replace(/\b\d{1,2}\b,? ?/, "")}`,
          detail: `Change in the number of US jobs in the latest month.\nAverage of the last three months: ${signedWhole(average)}\nTotal jobs: ${payrollFormat(points[points.length - 1][1])}`
        };
      }),
      tile(feeds.openings, value => has(value) ? compact(value * 1000, 2) : "—", { note: "Unfilled jobs in the US." }),
      tile(feeds.recession, fixed(2), { tone: alarm(0.5), meta: () => "Signals recession at 0.50", note: "The Sahm rule: how far unemployment has risen from its low of the past year." }),
      tile(feeds.sentiment, fixed(1), { note: "University of Michigan survey of US households. Higher is more optimistic." }),
      tile(feeds.gas, value => has(value) ? `$${Number(value).toFixed(2)}` : "—", { note: "Average US price for a gallon (3.8 litres) of regular petrol." })
    ].join("");
    return {
      subtitle: "US · STOCK AND CREDIT STRESS · JOBS · HOUSEHOLDS · UPDATED TWICE DAILY",
      html: `<div class="macro-regime">${ui.escapeHTML(verdict)}</div><div class="board-tiles">${tiles}</div>
        <div class="board-charts">${chartPanel("Stock volatility (VIX), last year", "vix")}${chartPanel("Risky company bond spread, percentage points, last year", "spread")}${chartPanel("New US jobless claims per week, thousands", "claims")}${chartPanel("US unemployment rate, percent", "unemployment")}</div>
        ${toolbar("economy")}${footer(ui, Object.values(feeds))}`,
      bind(card) {
        ui.addChart(card, "vix", pointsOf(feeds.vix), "#ff453a");
        ui.addChart(card, "spread", pointsOf(feeds.highYield), "#ff9f0a");
        ui.addChart(card, "claims", pointsOf(feeds.claims).map(point => ({ ...point, y: point.y / 1000 })), "#0a84ff");
        ui.addChart(card, "unemployment", pointsOf(feeds.unemployment), "#bf5af2");
      }
    };
  }

  // ---------------------------------------------------------------- Big trader positions
  const readingOf = position => !has(position) ? "—" : position >= 90 ? "Near its most bullish" : position <= 10 ? "Near its most bearish" : position >= 65 ? "More bullish than usual" : position <= 35 ? "More bearish than usual" : "Middle of its range";

  function positions(payload, ui) {
    const feed = payload.feeds.positions;
    const markets = feed.data?.markets || [];
    let group = "";
    const rows = markets.map(market => {
      const heading = market.group === group ? "" : `<tr class="board-group"><th colspan="6" scope="colgroup">${ui.escapeHTML(market.group)}</th></tr>`;
      group = market.group;
      const place = has(market.rangePosition) ? market.rangePosition : null;
      const range = place === null ? "—" : `<div class="range-bar" role="img" aria-label="${Math.round(place)} percent of the way from the year's most bearish to its most bullish position" title="Lowest ${signedWhole(market.low)} · highest ${signedWhole(market.high)}"><span style="left:${place.toFixed(1)}%"></span></div>`;
      return `${heading}<tr><td>${ui.escapeHTML(market.name)}</td><td class="${ui.changeTone(market.net)}">${signedWhole(market.net)}</td><td title="Compared with ${ui.escapeHTML(market.comparedWith || "n/a")}">${signedWhole(market.change)}</td><td>${market.share.toFixed(1)}%</td><td>${range}</td><td>${readingOf(place)}</td></tr>`;
    }).join("");
    const extremes = markets.filter(market => has(market.rangePosition) && (market.rangePosition >= 90 || market.rangePosition <= 10));
    const names = direction => extremes.filter(market => direction > 0 ? market.rangePosition >= 90 : market.rangePosition <= 10).map(market => market.name).join(", ") || "none";
    return {
      subtitle: `HEDGE FUNDS IN FUTURES · WEEKLY REPORT${feed.data ? ` · POSITIONS ON ${ui.formatMacroDate(feed.data.date).toUpperCase()}` : ""}${feed.status === "saved" ? " · SAVED COPY" : ""}`,
      html: `${markets.length ? `<div class="macro-regime">Near most bullish in a year: ${ui.escapeHTML(names(1))}<br>Near most bearish in a year: ${ui.escapeHTML(names(-1))}</div>` : ""}
        ${toolbar("economy", '<button class="data-export-button" type="button" data-positions-export>Download CSV</button>')}
        <div class="trade-table-scroll"><table class="trade-table positions-table"><thead><tr><th>Market</th><th>Net contracts</th><th>Weekly change</th><th>Share of market</th><th>Place in 1-year range</th><th>Reading</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="text-align:center">Trader positions are unavailable right now.</td></tr>'}</tbody></table></div>${footer(ui, [feed])}`,
      bind(card) {
        card.querySelector("[data-positions-export]").addEventListener("click", () => ui.downloadTabularData(`trader_positions_${feed.data?.date || "empty"}`, "csv",
          [["group", "Group"], ["name", "Market"], ["date", "Date"], ["net", "Net contracts"], ["change", "Weekly change"], ["share", "Share of market %"], ["low", "1-year low"], ["high", "1-year high"], ["rangePosition", "Place in range %"]].map(([key, label]) => ({ key, label })), markets));
      }
    };
  }

  // ---------------------------------------------------------------- US debt and auctions
  function debt(payload, ui) {
    const owed = { ...payload.feeds.debt }, interest = { ...payload.feeds.interest };
    const auctions = { ...part(payload, "auctions", "TreasuryDirect"), label: "Bond auctions" };
    const trillions = value => has(value) ? `$${(value / 1e12).toFixed(2)}T` : "—";
    const billions = value => has(value) ? `$${(value / 1e9).toFixed(value < 1e10 ? 1 : 0)}B` : "Not set yet";
    const cost = owed.data && interest.data ? owed.data.total * interest.data.rate / 100 : null;
    const tiles = [
      ui.feedTile(owed, "US government debt", data => ({ value: trillions(data.total), meta: `On ${ui.formatMacroDate(data.date)}`, detail: `Total public debt: $${whole(data.total)}\nHeld by investors: ${trillions(data.public)}\nHeld by US government funds: ${trillions(data.total - data.public)}` })),
      ui.feedTile(owed, "Added in a year", data => ({ value: trillions(data.added), meta: `About ${billions(data.added / data.days)} a day`, detail: `From ${trillions(data.yearAgo.total)} on ${ui.formatMacroDate(data.yearAgo.date)}\nto ${trillions(data.total)} on ${ui.formatMacroDate(data.date)}` })),
      ui.feedTile(interest, "Average interest rate", data => ({ value: `${data.rate.toFixed(2)}%`, meta: `On all US debt, ${ui.formatMacroDate(data.date)}`, detail: "Average rate the US pays on its outstanding debt. It rises slowly as old, cheaper debt is replaced." })),
      ui.feedTile(interest, "Yearly interest, estimated", () => ({ value: trillions(cost), meta: "Debt × average rate", detail: "A rough estimate: total debt multiplied by the average interest rate. The official figure differs because of timing and inflation-linked debt." }))
    ].join("");
    // Floating-rate notes sell at a margin over bills, and TIPS pay inflation on top of their yield.
    const auctionRate = row => !has(row.rate) ? "—" : row.rateType === "discount margin" ? `Bills + ${row.rate.toFixed(3)}%` : `${row.rate.toFixed(3)}%${/TIPS/.test(row.security) ? " + inflation" : ""}`;
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = (auctions.data?.upcoming || []).filter(row => row.date >= today);
    const recent = auctions.data?.recent || [];
    const resultRows = recent.map(row => `<tr><td>${ui.escapeHTML(row.security)}</td><td>${ui.escapeHTML(ui.formatMacroDate(row.date))}</td><td>${billions(row.amount)}</td><td title="${ui.escapeHTML(row.rateType || "")}">${auctionRate(row)}</td><td>${has(row.bidToCover) ? `${row.bidToCover.toFixed(2)}×` : "—"}</td><td>${has(row.indirectShare) ? `${row.indirectShare.toFixed(0)}%` : "—"}</td></tr>`).join("");
    return {
      subtitle: "US TREASURY · DEBT DAILY · AUCTIONS TWICE DAILY",
      html: `<div class="board-tiles">${tiles}</div>
        <div class="board-charts">${chartPanel("US government debt, trillion dollars, last year", "debt")}${listPanel(ui, "Upcoming auctions", "", upcoming.map(row => ({ name: row.security, detail: ui.formatMacroDate(row.date), value: billions(row.amount) })), auctions.data ? "No auctions are announced right now." : undefined)}</div>
        <div class="trade-table-scroll"><table class="trade-table auctions-table"><thead><tr><th>Latest results</th><th>Date</th><th>Amount</th><th>Interest rate</th><th>Bids per dollar sold</th><th>Indirect buyers</th></tr></thead><tbody>${resultRows || '<tr><td colspan="6" style="text-align:center">Auction results are unavailable right now.</td></tr>'}</tbody></table></div>
        ${toolbar("economy")}${footer(ui, [owed, interest, auctions])}`,
      bind(card) { ui.addChart(card, "debt", owed.data?.points, "#0a84ff"); }
    };
  }

  // ---------------------------------------------------------------- Internet activity
  function internet(payload, ui) {
    const read = (name, provider, label) => ({ ...part(payload, name, provider), label });
    const steam = read("steam", "Steam", "Steam"), github = read("github", "GitHub", "GitHub"), trends = read("trends", "Google Trends", "Google Trends"), sites = read("sites", "Tranco", "Site ranks"), pornhub = read("pornhub", "Pornhub Insights", "Pornhub Insights");
    const { npm, wikipedia, articles } = payload.feeds;
    const last = points => points[points.length - 1];
    const weekEarlier = points => points.filter(point => last(points).x - point.x >= 7 * DAY).pop()?.y ?? null;
    const weekly = points => { const before = weekEarlier(points); return before ? `${ui.formatSignedPercent((last(points).y / before - 1) * 100, 1)} on a week earlier` : ""; };
    const day = time => ui.formatMacroDate(new Date(time).toISOString());
    const site = sites.data?.ranks.find(item => item.domain === "pornhub.com");
    const githubDays = (github.data?.daily || []).map(([date, count]) => ({ x: Date.parse(date), y: count }));
    // Valve publishes players in game only as a current total, so a full day has to be estimated.
    const playedHours = steam.data && has(steam.data.playing) && steam.data.onlineWithPlaying ? steam.data.average24h * (steam.data.playing / steam.data.onlineWithPlaying) * 24 : null;
    const tiles = [
      ui.feedTile(steam, "Steam users online", data => ({ value: compact(data.online), meta: `24-hour peak ${compact(data.peak24h)}`, detail: `Signed in: ${whole(data.online)}\n24-hour peak: ${whole(data.peak24h)}\n24-hour average: ${whole(data.average24h)}\nRead at ${new Date(data.readAt).toLocaleString()}` })),
      ui.feedTile(steam, "In a Steam game", data => ({ value: compact(data.playing), meta: has(data.playing) ? `${(data.playing / data.onlineWithPlaying * 100).toFixed(0)}% of users online` : "Total unavailable", detail: `Players in a game: ${whole(data.playing)}` })),
      ui.feedTile(steam, "Steam hours played, estimate", () => ({ value: compact(playedHours, 0), meta: "In the last 24 hours", detail: "Average users online over 24 hours × the share who were in a game when read × 24. Valve does not publish the exact figure." })),
      ui.feedTile(github, "GitHub repos ever created", data => ({ value: compact(data.newestId, 2), meta: "Public, private and deleted", detail: `Newest repository number: ${whole(data.newestId)}\nGitHub numbers repositories in order, so this is close to how many have ever been made. It does not publish a live total of public ones.` })),
      ui.feedTile(github, "New public GitHub repos", () => ({ value: githubDays.length ? compact(last(githubDays).y, 0) : "—", meta: githubDays.length ? `On ${day(last(githubDays).x)}` : "", detail: `Created that day: ${githubDays.length ? whole(last(githubDays).y) : "—"}\n${githubDays.length ? weekly(githubDays) : ""}` })),
      ui.feedTile(npm, "npm downloads in a day", data => ({ value: compact(last(data).y), meta: weekly(data), detail: `JavaScript packages downloaded on ${day(last(data).x)}: ${whole(last(data).y)}\nMostly automated builds, so weekends and holidays are quiet.` })),
      ui.feedTile(wikipedia, "Wikipedia views in a day", data => ({ value: compact(last(data).y), meta: weekly(data), detail: `Pages read by people on ${day(last(data).x)}, all languages: ${whole(last(data).y)}` })),
      ui.feedTile(site ? sites : { ...sites, data: null }, "Pornhub popularity rank", () => ({ value: `#${whole(site.rank)}`, meta: has(site.previousRank) ? `#${whole(site.previousRank)} a month earlier` : "Among all websites", detail: `Place among all internet domains on ${ui.formatMacroDate(site.date)}.\nPornhub does not publish live traffic, so this uses the Tranco ranking.` }))
    ].join("");
    const trendRows = region => (trends.data?.regions[region] || []).map(item => ({ name: item.title, detail: item.headline, url: item.url, title: item.headline, value: item.traffic, change: "searches" }));
    const siteRows = (sites.data?.ranks || []).map(item => {
      const moved = has(item.previousRank) ? item.previousRank - item.rank : 0;
      return { name: item.name, detail: item.domain, value: `#${whole(item.rank)}`, change: moved ? `${moved > 0 ? "▲" : "▼"} ${whole(Math.abs(moved))} in a month` : "No change", tone: moved > 0 ? "positive" : moved < 0 ? "negative" : "" };
    });
    const steamDays = steam.data?.hourly.length ? Math.max(1, Math.round((last(steam.data.hourly)[0] - steam.data.hourly[0][0]) / DAY)) : 0;
    return {
      subtitle: "STEAM · GITHUB · GOOGLE TRENDS · WIKIPEDIA · NPM · SITE POPULARITY",
      html: `<div class="board-tiles">${tiles}</div>
        <div class="board-charts">${chartPanel(`Steam users online, millions${steamDays ? `, last ${steamDays} ${steamDays === 1 ? "day" : "days"}` : ""}`, "steam")}${chartPanel("New public GitHub repos per day, thousands", "github")}${chartPanel("Wikipedia page views per day, millions", "wikipedia")}${chartPanel("npm downloads per day, billions", "npm")}</div>
        <div class="board-lists">
          ${listPanel(ui, "Trending on Google in Sweden", "", trendRows("SE"))}${listPanel(ui, "Trending on Google in the US", "", trendRows("US"))}
          ${listPanel(ui, "Most played on Steam now", "", (steam.data?.games || []).map(game => ({ name: game.name, url: game.url, detail: `Today's peak ${whole(game.peak)}`, value: whole(game.players), change: "playing" })))}
          ${listPanel(ui, "Most read on English Wikipedia", articles.data ? ui.formatMacroDate(articles.data.date) : "", (articles.data?.articles || []).map(item => ({ name: item.title, url: item.url, detail: "", value: whole(item.views), change: "views" })))}
          ${listPanel(ui, "Website popularity", "Rank among all internet domains, counted by network traffic", siteRows)}
          ${listPanel(ui, "Latest Pornhub Insights reports", "Statistics articles, no videos", (pornhub.data?.reports || []).map(item => ({ name: item.title, url: item.url, detail: ui.formatMacroDate(item.date), value: "" })))}
        </div>${toolbar("internet")}${footer(ui, [steam, github, trends, sites, pornhub, npm, wikipedia, articles])}`,
      bind(card) {
        const scaled = (points, divisor) => (points || []).map(point => ({ ...point, y: point.y / divisor }));
        ui.addChart(card, "steam", (steam.data?.hourly || []).map(([x, users]) => ({ x, y: users / 1e6 })), "#0a84ff");
        ui.addChart(card, "github", scaled(githubDays, 1000), "#32d74b");
        ui.addChart(card, "wikipedia", scaled(wikipedia.data, 1e6), "#bf5af2");
        ui.addChart(card, "npm", scaled(npm.data, 1e9), "#ff9f0a");
      }
    };
  }

  global.SentinelBoards = { stress, positions, debt, internet };
})(globalThis);
