# Predict Analytics — Mainnet data path

## What is connected

- Static dashboard served by Vercel.
- `/api/leaderboard` reads Sui Mainnet events from the public Sui fullnode using `suix_queryEvents`.
- Mainnet event type origins are taken from the current DeepBook Predict deployment manifest:
  - Predict original package: `0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba`
  - Predict Orders original package: `0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903`
- Event streams used: `OrderMinted`, `LiveOrderRedeemed`, `OpenRecordSettled`, and `QueuedOrderFilled`.
- The UI supports 24H, 7D, 30D, and All Time; leaderboard sorting; wallet search; wallet profile metrics; recent event history; and a realized P&L activity plot.

## Important limitations

This is an **on-demand RPC event scanner**, not a persistent indexer. The official Sui documentation says there is no indexed read service for the current Mainnet deployment; the older public read-service URLs are for a retired Testnet deployment and must not be used for Mainnet.

The API currently scans at most 18 pages of 100 events per event type on each request. If a stream has more history, the response is explicitly marked partial. The scan is cached briefly by Vercel, but it does not maintain a database, checkpoint cursor, or durable wallet catalogue. A complete historical leaderboard and robust long-term trade reconstruction require a persistent worker plus database (or a maintained indexer service).

## Accounting notes

- Position entry cost is reconstructed from mint premium, net trading fee after subsidy, builder fee, penalty fee, inventory-impact charge, and the matching queued order fee.
- Partial close basis is allocated pro rata by quantity.
- Settled payout is joined to the latest order ID and the position root chain.
- Wallet ownership for settlement events is joined through account IDs observed in Predict mint/close events.

This first pass is intended to validate the Mainnet event path and provide transparent, clearly labelled partial results. It should not be presented as a complete or audited P&L record until the persistent indexer is deployed and the event joins are tested against known wallets and transactions.

## Deployment

- GitHub: https://github.com/sahadhat/uyu
- Vercel: https://uyu-git-main-rubbel.vercel.app
- No paid database, indexer, RPC vendor, or other paid service is configured.
