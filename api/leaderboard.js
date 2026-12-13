const RPC = "https://fullnode.mainnet.sui.io:443";
const PREDICT = "0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba";
const ORDERS = "0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903";
const EVENT_TYPES = {
  minted: `${PREDICT}::order_events::OrderMinted`,
  redeemed: `${PREDICT}::order_events::LiveOrderRedeemed`,
  settled: `${ORDERS}::queue_events::OpenRecordSettled`,
  filled: `${ORDERS}::queue_events::QueuedOrderFilled`,
};
const MAX_PAGES = 18;
const PAGE_SIZE = 100;

async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`Sui RPC returned HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(body.error.message || "Sui RPC error");
  return body.result;
}

async function readEvents(type, cutoff) {
  const events = [];
  let cursor = null;
  let complete = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await rpc("suix_queryEvents", [
      { MoveEventType: type }, cursor, PAGE_SIZE, true,
    ]);
    const rows = result.data || [];
    let olderThanWindow = false;
    for (const event of rows) {
      const timestamp = Number(event.timestampMs || 0);
      if (cutoff && timestamp && timestamp < cutoff) {
        olderThanWindow = true;
        continue;
      }
      events.push(event);
    }
    if (olderThanWindow || !result.hasNextPage || !result.nextCursor) {
      complete = true;
      break;
    }
    cursor = result.nextCursor;
  }
  return { events, complete };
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
  return { rows, history };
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
    const results = await Promise.all(Object.entries(EVENT_TYPES).map(async ([name, type]) =>
      [name, await readEvents(type, 0)]));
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
      complete, partial: !complete, wallets: rows.length, totals, leaderboard: rows.slice(0, 100),
      profile: walletFilter ? rows.find((row) => row.wallet === walletFilter) || null : null,
      history: walletHistory,
      source: "Sui Mainnet fullnode event history",
      note: complete ? null : "RPC page cap reached; results may not include the full requested history.",
    });
  } catch (error) {
    res.status(502).json({ error: "Unable to read Mainnet events", detail: error.message });
  }
};
