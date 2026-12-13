# Predict Analytics — Mainnet data path

## Architecture

- Dashboard: static frontend hosted on Vercel Hobby.
- Read API: Vercel /api/leaderboard reads indexed rows from Supabase Postgres using the public anon key.
- Persistent storage: Supabase tables predict_events, predict_indexer_cursors, and predict_indexer_status.
- Ingestion: Supabase Edge Function predict-mainnet-indexer uses Sui gRPC LedgerService.ListEvents to poll four Predict event streams.
- Scheduler: GitHub Actions runs the indexer workflow every five minutes. The function throttles calls to one per 45 seconds.

## Mainnet contracts and events

- Predict original package: 0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba
- Predict Orders original package: 0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903
- Event streams: OrderMinted, LiveOrderRedeemed, OpenRecordSettled, and QueuedOrderFilled.
- Documented Predict Mainnet deployment checkpoint: 321804009.\n- Operational starting checkpoint: the public fullnode initially returned a lowest-available checkpoint around 350153000, so the indexer falls forward to the node's retained-history floor when older checkpoints are unavailable. This means current All Time results do not include the earliest deployment history.

The indexer stores raw event JSON, parsed fields, transaction digest, event sequence, checkpoint, timestamp, wallet/account IDs, and a resumable per-stream gRPC cursor. Writes are deduplicated by stream + transaction digest + event sequence.

## Dashboard

The UI supports 24H, 7D, 30D, and All Time filters; leaderboard sorting by net profit, volume, ROI, win rate, and trades; wallet lookup; wallet metrics; trade history; and a realized P&L plot.

The Vercel API currently reads up to 10,000 newest events per stream per request. Results are marked partial while the indexer is building history or when the API row cap is reached.

## Important limitations

- The public Sui Mainnet fullnode is rate-limited. The indexer is periodic, not a continuous low-latency stream.
- GitHub Actions scheduling can be delayed and is subject to free-tier usage limits.
- Initial indexing is incremental from the documented Predict Mainnet start checkpoint. A full historical backfill may take time.
- Fullnode retention may not include the oldest history; Sui Archival Store is required beyond the node's retained range.
- P&L reconstruction is an analytical estimate, not an audited statement. Partial closes are allocated pro rata; settlement ownership is joined through account IDs seen in other Predict events. Validate against known transactions before treating figures as definitive.
- Win/loss counts are based on realized close/settlement events; partial closes can make close counts differ from entry trade counts.

## Security

- The public API key is used only for SELECT access to event and status rows.
- RLS is enabled on all indexer tables. Anonymous and authenticated roles cannot write event, cursor, or status rows.
- The service-role key remains server-side in the Supabase Edge Function environment and is not committed to GitHub or Vercel.
- The indexer function requires a valid Supabase JWT.

## Deployment

- GitHub: https://github.com/sahadhat/uyu
- Vercel: https://uyu-git-main-rubbel.vercel.app
- Supabase project region: ap-south-1.
- No paid service or paid tier was intentionally enabled.
