# DeepBook Predict Mainnet indexer plan

This repository's dashboard is intentionally data-empty until event ingestion and P&L reconstruction are verified. This document pins the current Mainnet deployment and defines the first event sources. Do not use legacy `predict-8-21` Testnet endpoints or the old Testnet package IDs.

## Network and deployment

- Network: Sui Mainnet
- Chain identifier: `35834a8a`
- Deployment: `deepbook-predict-mainnet`
- First deployment checkpoint: `321804009`
- Public gRPC endpoint: `https://fullnode.mainnet.sui.io:443`
- Predict protocol version: 5
- Predict orders protocol version: 2

### Package IDs

| Package | Current call target | Original type ID |
|---|---|---|
| Predict | `0xb0aaafe0d7ddd754243202fb6337e503be98d8f363f6343a46c59540180be463` | `0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba` |
| Predict orders | `0x48e78879ee871c7c94807ee895e83a87c16bb37c8a558ac23584a315a2312dce` | `0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903` |

Important: Move calls use current call targets, but event type tags use the package ID that defined the event type. Some Predict event types introduced in protocol v4 use the Mainnet Predict publish-4 defining ID `0x98235c58` (full ID must be read from the official deployment manifest/source); protocol-v5 types use the current Predict ID. Resolve these from the SDK/deployment metadata rather than guessing.

## Events required for wallet statistics

Predict events (defined in `deepbook_predict`):

- `order_events::OrderMinted`: position opened; includes `account_id`, `owner`, `order_id`, `position_root_id`, strike ticks, quantity, premium, trading fee, fee subsidy, builder fee, penalty, referral fee, inventory-impact charge, and timestamp.
- `order_events::LiveOrderRedeemed`: early full/partial close; includes `position_root_id`, `quantity_closed`, `remaining_quantity`, optional replacement order ID, gross redeem amount and fees/rebate.
- `config_events::MarketCreated`: expiry, tick size, admission tick size and market ID.
- `config_events::MarketSettled`: settlement price and source.

Predict orders events (defined in `deepbook_predict_orders`):

- `queue_events::OrderEnqueued`: order queue placement.
- `queue_events::QueuedOrderFilled`: filled quantity/amount and order fee; emitted alongside the Predict mint/redeem event.
- `queue_events::QueuedOrderRefunded`: refunded queue records; do not count as completed trades.
- `queue_events::OpenRecordSettled`: terminal payout per open record, including `account_id`, `order_id`, and `payout`.

The event type strings must use the exact defining package ID for each type, not blindly the latest call target. The indexer should subscribe to both package lineages and verify event type strings against a known Mainnet transaction before enabling public stats.

## Accounting and identity rules

- Use `owner` as the public wallet address, and retain `account_id` as the canonical Predict account identity. Do not confuse it with an AccountWrapper object ID.
- A position's stable economic identity is `position_root_id`; partial live closes can replace `order_id` while retaining the same root. Follow replacement chains rather than counting each replacement as a new trade.
- Join the queue fill event and Predict fill event from the same transaction to capture the separate `order_fee`. Match by transaction digest and account/market context, then validate the event ordering and shape against real Mainnet transactions.
- A queued order can be refunded. Enqueue events are not trades; only successful fills count.
- A position can be sold early or paid at settlement. `OpenRecordSettled` is the relevant terminal payout event; do not rely on the test-only `SettledOrderRedeemed` event.
- Keep all on-chain integer amounts as decimal strings / BigInt. USDC uses 6 decimals. Do not use floating-point arithmetic for accounting.
- Net P&L must account for premium, trading fees, builder fees, queue order fees, applicable charges/rebates, early-sale proceeds, and terminal payouts exactly once. ROI denominator and treatment of partial exits must be documented before publishing rankings.
- Do not label a metric as win rate until the definition of a completed winning/losing position is fixed (including early exits and partial closes).

## Indexer requirements

1. Backfill from checkpoint `321804009` using Sui gRPC `LedgerService.ListEvents`, then poll/stream with resumable cursors. The legacy `suix_queryEvents` JSON-RPC method is deprecated and must not be used.
2. Persist events idempotently using transaction digest + event index (and checkpoint position when available).
3. Store raw event JSON alongside normalized records so parsing can be replayed after decoder changes.
4. Track the last durable cursor/checkpoint and expose indexer lag/health.
5. Use a persistent database for the production event history. A static GitHub Actions artifact can be a temporary prototype, not the long-term event store.
6. Reconcile a sample of positions against on-chain account/market reads and known transaction histories before exposing leaderboard totals.

## Current status

The website is a static frontend shell. No Mainnet event ingestion, database, wallet discovery, or P&L calculation is deployed yet. This document is an implementation specification, not a claim that the indexer is running.
