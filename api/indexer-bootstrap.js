export default async function handler(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const token = String(req.query.token || "");
  if (token !== "predict-indexer-bootstrap-2026-12-13-a8f42d") return res.status(404).end();
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return res.status(500).json({ error: "Supabase environment is missing" });
  try {
    const response = await fetch(url + "/functions/v1/predict-mainnet-indexer", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, apikey: key, "Content-Type": "application/json" },
      body: "{}",
    });
    const body = await response.text();
    res.status(response.status).setHeader("Cache-Control", "no-store").send(body);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}
