import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.8";
import { SuiGrpcClient } from "npm:@mysten/sui@3.0.0/grpc";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const sui = new SuiGrpcClient({ network: "mainnet", baseUrl: "https://fullnode.mainnet.sui.io:443" });

const types = {
  minted: "0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba::order_events::OrderMinted",
  redeemed: "0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba::order_events::LiveOrderRedeemed",
  settled: "0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903::queue_events::OpenRecordSettled",
  filled: "0x7cd41de311f8f3efb2c239b38773a4010fce3bef0120cd55f479843077c98903::queue_events::QueuedOrderFilled",
};
const INITIAL_CHECKPOINT = 350149794n;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}



function decodeProtoValue(value: any): any {
  if (Array.isArray(value)) return value.map(decodeProtoValue);
  if (!value || typeof value !== "object") return value;
  if (value.kind && typeof value.kind === "object") {
    const k = value.kind;
    switch (k.oneofKind) {
      case "stringValue": return k.stringValue;
      case "numberValue": return k.numberValue;
      case "boolValue": return k.boolValue;
      case "nullValue": return null;
      case "structValue": {
        const fields = k.structValue?.fields ?? {};
        return Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, decodeProtoValue(item)]));
      }
      case "listValue": return (k.listValue?.values ?? []).map(decodeProtoValue);
    }
  }
  if (value.fields && typeof value.fields === "object") {
    return Object.fromEntries(Object.entries(value.fields).map(([key, item]) => [key, decodeProtoValue(item)]));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeProtoValue(item)]));
}

function toJsonSafe(value: any): any {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [key, child] of Object.entries(value)) out[key] = toJsonSafe(child);
    return out;
  }
  return value;
}

function decodeCursor(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}
function encodeCursor(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("POST required", { status: 405 });
  try {
    const { data: status, error: statusReadError } = await db
      .from("predict_indexer_status").select("*").eq("id", true).maybeSingle();
    if (statusReadError) throw statusReadError;
    if (status?.last_success_at && Date.now() - Date.parse(status.last_success_at) < 45000) {
      return Response.json({ ok: true, skipped: true, reason: "recent successful run" });
    }

    const { error: runningError } = await db.from("predict_indexer_status").upsert({
      id: true, network: "mainnet", status: "running", last_error: null, updated_at: new Date().toISOString(),
    });
    if (runningError) throw runningError;

    let total = 0;
    const streams: Record<string, unknown> = {};

    for (const [name, eventType] of Object.entries(types)) {
      const { data: saved, error: cursorReadError } = await db
        .from("predict_indexer_cursors").select("*").eq("stream_name", name).maybeSingle();
      if (cursorReadError) throw cursorReadError;

      let startCheckpoint = INITIAL_CHECKPOINT;
      let cursor: string | null = saved?.end_cursor ?? null;
      let checkpoint: number | null = saved?.last_checkpoint ?? null;
      let reason = "UNKNOWN";
      let events: any[] = [];

      for (let attempt = 0; attempt < 6; attempt++) {
        const filter = { terms: [{ literals: [{ predicate: { oneofKind: "eventType", eventType: { eventType } } }] }] };
        const request: any = {
          readMask: { paths: ["event_type", "json", "checkpoint", "transaction_digest", "event_index", "sender"] },
          filter,
          options: { limit: 100, ...(cursor ? { after: decodeCursor(cursor) } : {}) },
          ...(!cursor ? { startCheckpoint } : {}),
        };

        try {
          const stream = sui.ledgerService.listEvents(request);
          events = [];
          for await (const frame of stream.responses) {
            if (frame.watermark?.cursor) cursor = encodeCursor(frame.watermark.cursor);
            if (frame.watermark?.checkpoint != null) checkpoint = Number(frame.watermark.checkpoint);
            if (frame.event) events.push(frame.event);
            if (frame.end?.reason) reason = String(frame.end.reason);
          }
          break;
        } catch (error) {
          const message = errorMessage(error);
          const match = message.match(/lowest available checkpoint is\s+(\d+)/i);
          if (!cursor && match && attempt < 5) {
            startCheckpoint = BigInt(match[1]);
            continue;
          }
          throw error;
        }
      }

      const decodedEvents = events.map((event: any) => ({
        event,
        parsed: event.json && typeof event.json === "object" ? decodeProtoValue(event.json) : {},
      }));
      const accountIds = [...new Set(decodedEvents
        .map(({ parsed }) => parsed.account_id ?? parsed.accountId ?? parsed.account)
        .filter(Boolean).map((id: unknown) => String(id).toLowerCase()))];
      const accountOwners = new Map<string, string>();
      const ambiguousAccounts = new Set<string>();
      if (accountIds.length) {
        const { data: ownerRows, error: ownerError } = await db
          .from("predict_events").select("account_id,owner_wallet")
          .in("account_id", accountIds).not("owner_wallet", "is", null);
        if (ownerError) throw ownerError;
        for (const row of ownerRows ?? []) {
          if (!row.account_id || !row.owner_wallet) continue;
          const key = String(row.account_id).toLowerCase();
          const wallet = String(row.owner_wallet).toLowerCase();
          const known = accountOwners.get(key);
          if (known && known !== wallet) {
            accountOwners.delete(key);
            ambiguousAccounts.add(key);
          } else if (!ambiguousAccounts.has(key)) {
            accountOwners.set(key, wallet);
          }
        }
      }

      const rows = decodedEvents.map(({ event, parsed }: any) => {
        const txDigest = event.transactionDigest;
        const eventIndex = Number(event.eventIndex);
        if (!txDigest || !Number.isFinite(eventIndex)) {
          throw new Error(`Malformed ${name} event: missing transactionDigest/eventIndex; fields=${Object.keys(event ?? {}).join(",")}`);
        }
        const owner = parsed.owner ?? parsed.owner_wallet ?? parsed.wallet ?? parsed.trader;
        const accountId = parsed.account_id ?? parsed.accountId ?? parsed.account;
        const attributedOwner = owner ? String(owner).toLowerCase() : (accountId ? accountOwners.get(String(accountId).toLowerCase()) : null);
        return {
          event_key: `${name}:${txDigest}:${eventIndex}`,
          event_type: event.eventType || eventType,
          stream_name: name,
          tx_digest: txDigest,
          event_index: eventIndex,
          checkpoint: event.checkpoint == null ? checkpoint : Number(event.checkpoint),
          timestamp_ms: parsed.onchain_timestamp_ms != null ? Number(parsed.onchain_timestamp_ms) : null,
          owner_wallet: attributedOwner || null,
          account_id: accountId ? String(accountId).toLowerCase() : null,
          parsed_json: parsed,
          raw_event: toJsonSafe(event),
        };
      });

      if (rows.length) {
        const { error } = await db.from("predict_events").upsert(rows, { onConflict: "event_key" });
        if (error) throw error;
        total += rows.length;
        checkpoint = rows[rows.length - 1].checkpoint ?? checkpoint;
      }

      if (cursor) {
        const { error } = await db.from("predict_indexer_cursors").upsert({
          stream_name: name,
          end_cursor: cursor,
          last_checkpoint: checkpoint,
          last_timestamp_ms: null,
          events_seen: (saved?.events_seen || 0) + rows.length,
          updated_at: new Date().toISOString(),
        });
        if (error) throw error;
      }

      streams[name] = { events: rows.length, reason, startingCheckpoint: Number(startCheckpoint) };
    }

    const { error: doneError } = await db.from("predict_indexer_status").upsert({
      id: true, network: "mainnet", status: "ok", last_success_at: new Date().toISOString(),
      last_run_events: total, last_error: null, updated_at: new Date().toISOString(),
    });
    if (doneError) throw doneError;

    return Response.json({ ok: true, total, streams });
  } catch (error) {
    const message = errorMessage(error);
    console.error("predict-mainnet-indexer failed", error);
    await db.from("predict_indexer_status").upsert({
      id: true, network: "mainnet", status: "error", last_error: message.slice(0, 1000),
      updated_at: new Date().toISOString(),
    });
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
});