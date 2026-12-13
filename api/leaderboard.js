const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const EVENT_TYPES = {
  minted: "0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba::order_events::OrderMinted",
  redeemed: "0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba::order_events::LiveOrderRedeemed",
  settled: "0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903::queue_events::OpenRecordSettled",
  filled: "0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903::queue_events::QueuedOrderFilled",
};
const MAX_ROWS_PER_STREAM = 10000;

async function readEvents(streamName) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new Error("Supabase read configuration is missing");
  const url = new URL("/rest/v1/predict_events", SUPABASE_URL);
  url.searchParams.set("select", "*");
  url.searchParams.set("stream_name", "eq." + streamName);
  url.searchParams.set("order", "checkpoint.desc,event_index.desc");
  url.searchParams.set("limit", String(MAX_ROWS_PER_STREAM));
  const response = await fetch(url, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + SUPABASE_ANON_KEY },
  });
  if (!response.ok) throw new Error("Supabase event query failed: HTTP " + response.status);
  const rows = await response.json();
  return {
    events: rows.map((row) => ({
      type: row.event_type,
      parsedJson: row.parsed_json || {},
      timestampMs: row.timestamp_ms ?? Number(row.parsed_json?.onchain_timestamp_ms || 0),
      checkpoint: row.checkpoint,
      id: { txDigest: row.tx_digest, eventSeq: row.event_index },
    })).reverse(),
    complete: rows.length < MAX_ROWS_PER_STREAM,
  };
}

const n = (value) => {
  try { return Number(BigInt(value || 0)); } catch { return Number(value || 0) || 0; }
};
const key = (wallet, market, root) => [wallet, market, String(root)].join(":");
const walletOf = (row) => String(row.owner || "").toLowerCase();
const idString = (value) => {
  if (value && typeof value === "object") value = value.id ?? value.bytes ?? "";
  return String(value || "").toLowerCase();
};
const field = (row, name) => row?.parsedJson?.[name] ?? row?.[name] ?? 0;

function aggregate(events, range, cutoff) {
  const byWallet = new Map();
  const positions = new Map();
  const orderToPosition = new Map();
  const fillsByTx = new Map();
  const addWallet = (address) => {
    if (!byWallet.has(address)) byWallet.set(address, {
      wallet: address, trades: 0, wins: 0, losses: 0, volume: 0,
      payouts: 0, netProfit: 0, openCost: 0, openPositions: 0,
    });
    return byWallet.get(address);
  };
  const txKey = (event) => event.id?.txDigest || "";
  for (const event of events.filled) {
    const p = event.parsedJson || {};
    const k = [txKey(event), idString(p.account_id), idString(p.expiry_market_id)].join(":");
    fillsByTx.set(k, p);
  }
  const accountToWallet = new Map();
  for (const event of [...events.minted, ...events.redeemed]) {
    const p = event.parsedJson || {};
    if (p.account_id && p.owner) accountToWallet.set(idString(p.account_id), String(p.owner).toLowerCase());
  }
  const sorted = [...events.minted, ...events.redeemed, ...events.settled]
    .sort((a, b) => Number(a.timestampMs || 0) - Number(b.timestampMs || 0));
  const history = [];
  let unmatchedCloses = 0;
  for (const event of sorted) {
    const p = event.parsedJson || {};
    const wallet = walletOf(p) || accountToWallet.get(idString(p.account_id)) || "";
    if (!wallet || wallet === "0x") continue;
    const inRange = !cutoff || Number(event.timestampMs || p.onchain_timestamp_ms || 0) >= cutoff;
    const market = idString(p.expiry_market_id);
    const account = idString(p.account_id);
    const user = addWallet(wallet);
    const txFill = fillsByTx.get([txKey(event), account, market].join(":")) || {};
    if (event.type === EVENT_TYPES.minted) {
      const root = String(p.position_root_id || p.order_id || "0");
      const orderId = String(p.order_id || root);
      const quantity = n(p.quantity);
      const premium = n(p.premium);
      const tradingFee = Math.max(0, n(p.trading_fee) - n(p.fee_incentive_subsidy));
      const cost = premium + tradingFee + n(p.builder_fee) + n(p.penalty_fee) +
        n(p.inventory_impact_charge) + n(txFill.order_fee);
      const id = key(wallet, market, root);
      const current = positions.get(id) || { wallet, market, root, quantity: 0, cost: 0, openedAt: Number(event.timestampMs || p.onchain_timestamp_ms || 0), orderIds: new Set() };
      current.quantity += quantity;
      current.cost += cost;
      current.orderIds.add(orderId);
      positions.set(id, current);
      orderToPosition.set([wallet, market, orderId].join(":"), id);
      if (inRange) {
        user.trades += 1;
        user.volume += cost;
        history.push({ wallet, type: "Mint", timestampMs: Number(event.timestampMs || p.onchain_timestamp_ms || 0), market, quantity, amount: cost / 1e6, pnl: null });
      }
    } else if (event.type === EVENT_TYPES.redeemed) {
      const root = String(p.position_root_id || p.order_id || "0");
      const id = key(wallet, market, root);
      const current = positions.get(id);
      const quantity = n(p.quantity_closed);
      const oldQuantity = current?.quantity || 0;
      const allocatedCost = current && oldQuantity ? current.cost * Math.min(1, quantity / oldQuantity) : 0;
      const proceeds = n(p.redeem_amount) - n(p.trading_fee) - n(p.builder_fee) -
        n(p.penalty_fee) + n(p.inventory_impact_rebate) - n(txFill.order_fee);
      const pnl = proceeds - allocatedCost;
      if (inRange && current) {
        user.payouts += proceeds;
        user.netProfit += pnl;
        if (cutoff && current.openedAt < cutoff) user.volume += Math.max(0, allocatedCost);
        if (pnl > 0) user.wins += 1;
        else if (pnl < 0) user.losses += 1;
        history.push({ wallet, type: "Close", timestampMs: Number(event.timestampMs || p.onchain_timestamp_ms || 0), market, quantity, amount: proceeds / 1e6, pnl: pnl / 1e6 });
      } else if (inRange && !current) {
        unmatchedCloses += 1;
        history.push({ wallet, type: "Close · entry unavailable", timestampMs: Number(event.timestampMs || p.onchain_timestamp_ms || 0), market, quantity, amount: proceeds / 1e6, pnl: null });
      }
      if (current) {
        current.quantity = Math.max(0, oldQuantity - quantity);
        current.cost = Math.max(0, current.cost - allocatedCost);
        if (p.replacement_order_id != null) {
          const replacement = String(p.replacement_order_id);
          current.orderIds.add(replacement);
          orderToPosition.set([wallet, market, replacement].join(":"), id);
        }
        positions.set(id, current);
      }
    } else if (event.type === EVENT_TYPES.settled) {
      const orderId = String(p.order_id || "");
      const id = orderToPosition.get([wallet, market, orderId].join(":"));
      const current = id ? positions.get(id) : null;
      const payout = n(p.payout);
      const cost = current?.cost || 0;
      const pnl = payout - cost;
      if (inRange && current) {
        user.payouts += payout;
        user.netProfit += pnl;
        if (cutoff && current.openedAt < cutoff) user.volume += Math.max(0, cost);
        if (pnl > 0) user.wins += 1;
        else if (pnl < 0) user.losses += 1;
        history.push({ wallet, type: "Settlement", timestampMs: Number(event.timestampMs || p.onchain_timestamp_ms || 0), market, quantity: current.quantity, amount: payout / 1e6, pnl: pnl / 1e6 });
      }
      if (current) {
        current.quantity = 0;
        current.cost = 0;
        positions.delete(id);
      }
    }
  }
  for (const position of positions.values()) {
    const user = addWallet(position.wallet);
    user.openCost += position.cost;
    if (position.quantity > 0) user.openPositions += 1;
  }
  const rows = [...byWallet.values()].map((u) => ({
    ...u,
    volume: u.volume / 1e6,
    payouts: u.payouts / 1e6,
    netProfit: u.netProfit / 1e6,
    openCost: u.openCost / 1e6,
    winRate: (u.wins + u.losses) ? (u.wins / (u.wins + u.losses)) * 100 : 0,
    roi: u.volume ? (u.netProfit / (u.volume)) * 100 : 0,
  }));
  history.sort((a, b) => b.timestampMs - a.timestampMs);
  return { rows, history, unmatchedCloses };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const range = ["24H", "7D", "30D", "ALL"].includes(String(req.query.range || "").toUpperCase())
    ? String(req.query.range || "24H").toUpperCase() : "24H";
  const now = Date.now();
  const cutoff = range === "24H" ? now - 86400000 :
    range === "7D" ? now - 7 * 86400000 :
    range === "30D" ? now - 30 * 86400000 : 0;
  try {
    const results = await Promise.all(Object.entries(EVENT_TYPES).map(async ([name]) =>
      [name, await readEvents(name)]));
    const streams = Object.fromEntries(results.map(([name, result]) => [name, result.events]));
    const aggregated = aggregate(streams, range, cutoff);
    const rows = aggregated.rows.sort((a, b) => b.netProfit - a.netProfit);
    const totals = rows.reduce((acc, row) => ({
      trades: acc.trades + row.trades,
      volume: acc.volume + row.volume,
      netProfit: acc.netProfit + row.netProfit,
      payouts: acc.payouts + row.payouts,
    }), { trades: 0, volume: 0, netProfit: 0, payouts: 0 });
    const complete = results.every(([, result]) => result.complete);
    const walletFilter = String(req.query.wallet || "").toLowerCase();
    const walletHistory = walletFilter
      ? aggregated.history.filter((item) => item.wallet === walletFilter).slice(0, 100)
      : [];
    res.status(200).json({
      network: "mainnet", range, updatedAt: new Date().toISOString(),
      complete: false, partial: true, wallets: rows.length, totals, leaderboard: rows.slice(0, 100),
      profile: walletFilter ? rows.find((row) => row.wallet === walletFilter) || null : null,
      history: walletHistory,
      unmatchedCloses: aggregated.unmatchedCloses,
      source: "Sui Mainnet gRPC events indexed in Supabase",
      note: "Partial dataset: the public fullnode does not expose the earliest Predict history. Close events whose original entry is outside the indexed window are shown without P&L and excluded from profit/ROI. " + aggregated.unmatchedCloses + " unmatched close(s) in this selected period.",
    });
  } catch (error) {
    res.status(502).json({ error: "Unable to read Mainnet events", detail: error.message });
  }
};
