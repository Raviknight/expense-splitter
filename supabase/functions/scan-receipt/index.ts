// scan-receipt — Supabase Edge Function (multi-provider fallback)
// ----------------------------------------------------------------------------
// Turns a receipt/statement IMAGE or PDF into expense rows.
//   • IMAGE → a vision model.
//   • PDF   → we extract the text OURSELVES (unpdf, free), then a TEXT model.
// The model flags low-confidence rows ("uncertain") and an unreadable file
// ("unreadable"). Returns { ok, expenses, unreadable }.
//
// RELIABILITY — why this is shaped the way it is:
//   Scanning used to break every few months because each provider was pinned to
//   ONE free-tier model, and free/preview models are exactly the ones that get
//   renamed, retired and rate-limited without notice. Two layers now absorb that:
//
//     1. Each provider takes a LIST of candidate models, not one. OpenRouter
//        accepts the whole list in a single request and fails over internally
//        (rate-limit, downtime, moderation, context errors), billing only the
//        model that actually ran. Groq has no such feature, so we walk its list
//        ourselves.
//     2. Providers are still tried in order: OpenRouter → Groq.
//
//   So a retired model is no longer an outage, and swapping models is a SECRET
//   change (comma-separated list) — no code edit, no redeploy.
//
//   The defaults below are cheap PAID models on purpose. At roughly 1.8k input
//   + 300 output tokens per receipt, a scan costs ~$0.0003 (about 3,000 scans
//   per dollar). Paid models are versioned and deprecated on a published
//   schedule; free ones just vanish. Groq's free tier stays as a safety net.
//
// IMPORTANT: verify each provider FIRST with `node scripts/test-providers.mjs`
// (fill scripts-friendly keys in .env.providers) before relying on them here.
// A scheduled GitHub Actions job runs that same script weekly, so a dead model
// shows up as a red CI run instead of a user-reported bug.
//
// DEPLOY (Edge Functions → scan-receipt). Secrets (set the ones you use):
//   OPENROUTER_API_KEY  (primary)   + optional OPENROUTER_VISION_MODELS / OPENROUTER_TEXT_MODELS
//   GROQ_API_KEY        (fallback)  + optional GROQ_VISION_MODELS / GROQ_TEXT_MODELS
//   (…_MODELS take a comma-separated list, tried in order. The older singular
//    …_MODEL names are still honoured so existing deployments keep working.)
// ----------------------------------------------------------------------------

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL      = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

// ── Scan quota ───────────────────────────────────────────────────────────────
// Enforced HERE, in the function, and nowhere else. A limit in App.jsx would be
// decorative: the anon key is public (it ships in the browser bundle), so anyone
// can call this endpoint directly and skip the UI entirely.
//
// SCAN_LIMIT_ENABLED lets counting run before enforcing starts. Usage accrues
// from day one, so real numbers are available to pick a sensible free tier,
// while nobody is blocked yet. Flip to "true" when ready — same dormant-gate
// pattern as PREMIUM_ENFORCED in App.jsx.
const SERVICE_ROLE_KEY     = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const SCAN_LIMIT_ENABLED   = Deno.env.get("SCAN_LIMIT_ENABLED") === "true";
const FREE_SCANS_PER_MONTH = Number(Deno.env.get("FREE_SCANS_PER_MONTH") || "20");

// Premium is a HIGHER cap, not an unlimited one. Every scan costs real money at
// the provider, so "unlimited" would mean one runaway loop on a paid account
// could spend without bound. 500/month is far beyond normal use — the honest
// version of unlimited is "a limit you will not reach, and we tell you where it
// is". Extra scans bought on top are added via scan_usage.bonus_scans (db/18).
const PREMIUM_SCANS_PER_MONTH = Number(Deno.env.get("PREMIUM_SCANS_PER_MONTH") || "500");

// ── Burst cap ────────────────────────────────────────────────────────────────
// The monthly quota bounds total damage but not SPEED: a script could spend a
// whole month's allowance in seconds. This applies to EVERYONE, premium
// included, because it exists to stop runaway loops and abuse rather than to
// ration a plan. Nobody scans 8 receipts in a minute by hand.
//
// Unlike the monthly cap this is NOT gated behind SCAN_LIMIT_ENABLED — that
// flag delays *rationing* while real usage accrues, whereas a runaway loop is
// never acceptable and costs money the moment it happens.
const BURST_WINDOW_MS = 60_000;
// The upload types a receipt scan can be. Anything else is refused before a
// credit is claimed.
const ALLOWED_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf",
]);
const BURST_MAX       = Number(Deno.env.get("SCAN_BURST_PER_MINUTE") || "8");

// Parse a comma-separated model list, dropping blanks/stray spaces.
const list = (v: string | undefined, fallback: string): string[] =>
  (v || fallback).split(",").map((s) => s.trim()).filter(Boolean);

// Candidate models per provider, in preference order. Vendor-diverse on purpose:
// if Google has a bad day the next pick is OpenAI, then Qwen — an outage at one
// vendor shouldn't take out every option.
const DEFAULT_MODELS = "google/gemini-2.5-flash-lite,openai/gpt-5-nano,qwen/qwen3.7-flash";

const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY");
const OPENROUTER_VISION  = list(
  Deno.env.get("OPENROUTER_VISION_MODELS") ?? Deno.env.get("OPENROUTER_VISION_MODEL"),
  DEFAULT_MODELS,
);
const OPENROUTER_TEXT = list(
  Deno.env.get("OPENROUTER_TEXT_MODELS") ?? Deno.env.get("OPENROUTER_TEXT_MODEL"),
  DEFAULT_MODELS,
);

const GROQ_API_KEY = Deno.env.get("GROQ_API_KEY");
const GROQ_VISION  = list(
  Deno.env.get("GROQ_VISION_MODELS") ?? Deno.env.get("GROQ_VISION_MODEL"),
  "meta-llama/llama-4-scout-17b-16e-instruct",
);
const GROQ_TEXT = list(
  Deno.env.get("GROQ_TEXT_MODELS") ?? Deno.env.get("GROQ_TEXT_MODEL"),
  "llama-3.3-70b-versatile",
);

// Origins allowed to call this function from a browser.
//
// Was "*", which let ANY website invoke it. That matters here because a signed-in
// user's browser will happily attach their token: a malicious page could spend
// this user's scan quota (and the account's real AI credit) without them
// noticing. An allowlist costs nothing and removes that.
//
// CORS is a browser control, not a server one — it does not stop a script
// calling the endpoint directly. The real protections remain the auth check and
// the per-user quota below; this just closes the drive-by case.
const ALLOWED_ORIGINS = [
  "https://splitab.app",
  "http://localhost:5173",   // local dev server
];
function corsFor(req: Request) {
  const origin = req.headers.get("Origin") || "";
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    // Responses differ per origin, so caches must key on it.
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

const CORS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGINS[0],
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
// `cors` is set per-request in the handler so the echoed Origin is correct.
let cors: Record<string, string> = CORS;
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

const PROMPT = `You extract expenses from a receipt or bank/card statement for a bill-splitting app.
Return ONLY a JSON object: {"expenses":[{"date":"YYYY-MM-DD","description":"string","amount":number,"category":"string","uncertain":boolean,"note":"string"}]}.
Rules:
- amount is a positive number (no currency symbols).
- FIRST decide which kind of document this is, because it changes everything:
  * STATEMENT (a bank or card statement: many different merchants, many dates) →
    return ONE expense PER LINE. That is the whole point of reading a statement.
  * RECEIPT (a single purchase from ONE merchant, one date, one final total) →
    return EXACTLY ONE expense: the merchant as description and the FINAL TOTAL
    as amount. Do NOT list the individual items that were bought.
- This is a bill-SPLITTING app. The group shares the restaurant bill, not each
  dish, so a dinner receipt with twelve items is ONE expense of the total. The
  same goes for a long supermarket receipt: one expense, the amount paid.
- On a RECEIPT the final total already includes tax, tip and service, so use it
  as-is; do not add or subtract them and do not emit them as separate rows.
- On a STATEMENT ignore balances, running totals, opening/closing balances and
  any payment-to-card lines — they are not purchases.
- Missing date → use the document date; if none, "".
- category: short guess from this list — Restaurants, Drinks & Bars, Groceries,
  Convenience, Shopping, Household, Transportation, Fuel, Entertainment, Rent,
  Utilities, Internet & Phone, Health, Pharmacy, Flights, Lodging, Car Rental,
  Tolls, Parking, Attractions, Auto Service, Government, Other.
- uncertain: true for any row that was illegible/blurry/low-confidence (put a short reason in note); else false.
- Return {"expenses":[]} if no purchases, and {"expenses":[],"unreadable":true} if too unclear to read at all.`;

function parseResult(content: string): { rows: any[]; unreadable: boolean } {
  try {
    const cleaned = String(content).replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
    const obj = JSON.parse(cleaned);
    const rows = Array.isArray(obj) ? obj : (obj?.expenses ?? []);
    return { rows: Array.isArray(rows) ? rows : [], unreadable: obj?.unreadable === true };
  } catch {
    return { rows: [], unreadable: false };
  }
}
function normalize(rows: any[]) {
  return rows.map((e) => ({
    date: typeof e?.date === "string" ? e.date : "",
    description: String(e?.description ?? "").trim() || "Scanned expense",
    amount: Math.abs(Number(e?.amount)) || 0,
    category: String(e?.category ?? "Other").trim() || "Other",
    uncertain: e?.uncertain === true,
    note: String(e?.note ?? "").trim(),
  })).filter((e) => e.amount > 0);
}

const pickContent = (data: any): string =>
  data?.choices?.[0]?.message?.content ?? "{}";

// OpenRouter: send the WHOLE candidate list in one request. OpenRouter picks the
// first model that works, falling back on rate-limiting, provider downtime,
// moderation rejections and context-length errors — and bills only the model
// that actually ran (returned in the response's `model` field).
async function openrouter(models: string[], messages: unknown[]): Promise<string> {
  const resp = await fetch(OR_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      ...OR_HEADERS,
    },
    body: JSON.stringify({ models, temperature: 0, messages }),
  });
  if (!resp.ok) {
    throw new Error(`tried [${models.join(", ")}] → ${(await resp.text()).slice(0, 250)}`);
  }
  return pickContent(await resp.json());
}

// Groq is OpenAI-compatible but has NO models-array fallback, so we walk the
// list ourselves and keep the first success. Every failure is recorded, so a
// dead model names itself rather than hiding behind the next one.
async function groq(models: string[], messages: unknown[]): Promise<string> {
  const failures: string[] = [];
  for (const model of models) {
    try {
      const resp = await fetch(GROQ_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${GROQ_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, temperature: 0, messages }),
      });
      if (!resp.ok) throw new Error((await resp.text()).slice(0, 200));
      return pickContent(await resp.json());
    } catch (e) {
      failures.push(`${model} → ${String((e as Error)?.message ?? e)}`);
    }
  }
  throw new Error(failures.join(" ; "));
}

const OR_URL = "https://openrouter.ai/api/v1/chat/completions";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const OR_HEADERS = { "HTTP-Referer": "https://splitab.app", "X-Title": "Splitab" };
const visionMsg = (b64: string, mt: string) => [{ role: "user", content: [{ type: "text", text: PROMPT }, { type: "image_url", image_url: { url: `data:${mt};base64,${b64}` } }] }];
const textMsg   = (t: string) => [{ role: "system", content: PROMPT }, { role: "user", content: t }];

// One provider attempt: a label (so an error can say WHICH provider failed)
// plus the call itself.
type Attempt = { name: string; run: () => Promise<string> };

// Try each configured provider in order; return the first success.
//
// WHY every failure is collected instead of just the last one:
//   This used to keep only `lastErr`, so an earlier provider's failure was
//   silently overwritten by whatever the NEXT one said. With a dead provider
//   sitting last in the chain, every failure looked like that provider's fault
//   — even when the real cause was a missing key further up. The reported error
//   named the wrong thing and sent debugging the wrong way.
//   Now the thrown message lists every provider tried and why each one failed.
async function tryChain(attempts: Attempt[]): Promise<string> {
  if (attempts.length === 0) {
    throw new Error(
      "No AI provider is configured. Set OPENROUTER_API_KEY or GROQ_API_KEY.",
    );
  }
  const failures: string[] = [];
  for (const { name, run } of attempts) {
    try {
      return await run();
    } catch (e) {
      failures.push(`${name} → ${String((e as Error)?.message ?? e)}`);
    }
  }
  throw new Error(
    `All ${attempts.length} AI provider(s) failed. ${failures.join("  |  ")}`,
  );
}

// Quota bookkeeping lives in the database now: claim_scan() / refund_scan()
// in db/30_security_hardening.sql. It used to be read-then-write here, which
// let parallel requests share one count.

Deno.serve(async (req) => {
  cors = corsFor(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data: { user }, error: userErr } = await supabase.auth.getUser();
    if (userErr || !user) return json({ error: "You must be signed in." }, 401);

    // ── Quota check (before doing any paid work) ─────────────────────────────
    // Deliberately BEFORE the AI call: checking afterwards would still cost a
    // request to the provider, so an over-quota user could burn real money.
    const admin = SERVICE_ROLE_KEY ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY) : null;
    let quota: { used: number } | null = null;
    // Hoisted so the SUCCESS response can report the caller's real allowance.
    // It previously echoed FREE_SCANS_PER_MONTH unconditionally, which would
    // have told a premium user "3 of 20 left" while the server allowed 500.
    let monthlyLimit = FREE_SCANS_PER_MONTH;

    // Validate the upload BEFORE claiming a credit, so a malformed request
    // never costs the user a scan.
    const { fileBase64, mimeType } = await req.json().catch(() => ({}));
    if (!fileBase64 || !mimeType) return json({ error: "Send { fileBase64, mimeType }." }, 400);
    if (fileBase64.length > 12_000_000) return json({ error: "File is too large. Try a smaller image or a single page." }, 413);
    // Allow-list rather than any "image/*": SVG in particular is a document
    // format that can carry script, and nothing a camera produces is SVG.
    if (!ALLOWED_TYPES.has(String(mimeType))) {
      return json({ error: "Unsupported file type. Upload a photo (JPEG, PNG, WebP, HEIC) or a PDF." }, 415);
    }

    // FAIL CLOSED. Without the service role we cannot count usage, and an
    // uncounted scan endpoint is an open tap on the AI bill (audit 2026-12-22).
    if (!admin) {
      console.error("[scan-receipt] SUPABASE_SERVICE_ROLE_KEY missing — refusing to scan uncounted");
      return json({ error: "Scanning is temporarily unavailable. Please try again later." }, 503);
    }

    // ── ATOMIC claim (db/30 claim_scan) ──────────────────────────────────────
    // This used to READ the count, call the AI, then WRITE count+1. Fifty
    // parallel requests all read the same count, all passed, and all wrote the
    // same value — fifty scans billed, one counted. claim_scan checks the burst
    // cap and the monthly allowance AND increments in one locked statement, so
    // concurrent requests queue behind each other. A credit is refunded below
    // if the scan then fails (failed scans stay free).
    const { data: claim, error: claimErr } = await admin.rpc("claim_scan", {
      p_user:          user.id,
      p_free_limit:    FREE_SCANS_PER_MONTH,
      p_premium_limit: PREMIUM_SCANS_PER_MONTH,
      p_enforce:       SCAN_LIMIT_ENABLED,
      p_burst_max:     BURST_MAX,
      p_burst_window:  Math.round(BURST_WINDOW_MS / 1000),
    });
    if (claimErr || !claim) {
      // Most likely db/30 has not been run yet. Fail closed, loudly in the logs.
      console.error(`[scan-receipt] claim_scan failed (run db/30?) — ${claimErr?.message ?? "no result"}`);
      return json({ error: "Scanning is temporarily unavailable. Please try again later." }, 503);
    }

    if (!claim.ok && claim.code === "scan_rate_limited") {
      // Burst cap: always on, for everyone. 429 = "slow down", a different
      // remedy from "you are out of scans".
      const waitSec = Number(claim.retry_after) || 60;
      return json({
        error: `Too many scans at once. Try again in ${waitSec} second${waitSec === 1 ? "" : "s"}.`,
        code: "scan_rate_limited",
        retryAfterSeconds: waitSec,
      }, 429);
    }
    if (!claim.ok) {
      // 402 Payment Required — distinguishable from a generic failure so the
      // app can show an upgrade prompt rather than "something went wrong".
      return json({
        error: claim.is_premium
          ? `You've used all ${claim.limit} scans this month.`
          : `You've used all ${claim.limit} free scans this month.`,
        code: "scan_quota_exceeded",
        used: claim.used,
        limit: claim.limit,
        isPremium: claim.is_premium === true,
      }, 402);
    }
    monthlyLimit = Number(claim.limit) || monthlyLimit;
    quota = { used: Number(claim.used) || 0 };

    // From here a credit is held. Any exit other than a successful result —
    // a thrown provider error OR an early return (unreadable PDF) — gives it
    // back in the finally block below.
    let scanSucceeded = false;
    try {

    let content: string;

    if (String(mimeType).startsWith("image/")) {
      const m = visionMsg(fileBase64, mimeType);
      const attempts: Attempt[] = [];
      if (OPENROUTER_API_KEY) attempts.push({ name: "OpenRouter", run: () => openrouter(OPENROUTER_VISION, m) });
      if (GROQ_API_KEY)       attempts.push({ name: "Groq",       run: () => groq(GROQ_VISION, m) });
      content = await tryChain(attempts);

    } else if (mimeType === "application/pdf") {
      let text = "";
      try {
        // Pinned on purpose: an unpinned esm.sh import silently upgrades, so an
        // upstream breaking release could take out PDF scanning with no change
        // on our side. Bump this deliberately after testing.
        const { extractText, getDocumentProxy } = await import("https://esm.sh/unpdf@1.8.1");
        const bytes = Uint8Array.from(atob(fileBase64), (c) => c.charCodeAt(0));
        const pdf = await getDocumentProxy(bytes);
        const out = await extractText(pdf, { mergePages: true });
        text = (typeof out?.text === "string" ? out.text : Array.isArray(out?.text) ? out.text.join("\n") : "").trim();
      } catch (e) {
        console.error(`[scan-receipt] PDF parse failed — ${String((e as Error)?.message ?? e)}`);
        return json({ error: "Could not read this PDF." }, 422);
      }
      if (text.length < 40) return json({ error: "This PDF looks like scanned images (no selectable text). Try a photo instead." }, 422);

      const clipped = text.slice(0, 24000);
      const m = textMsg(clipped);
      const attempts: Attempt[] = [];
      if (OPENROUTER_API_KEY) attempts.push({ name: "OpenRouter", run: () => openrouter(OPENROUTER_TEXT, m) });
      if (GROQ_API_KEY)       attempts.push({ name: "Groq",       run: () => groq(GROQ_TEXT, m) });
      content = await tryChain(attempts);

    } else {
      return json({ error: "Unsupported file type. Upload an image or a PDF." }, 415);
    }

    const { rows, unreadable } = parseResult(content);
    scanSucceeded = true;

    return json({
      ok: true,
      expenses: normalize(rows),
      unreadable,
      // Lets the app show "3 of 20 left" without another round trip.
      quota: { used: quota.used, limit: monthlyLimit, enforced: SCAN_LIMIT_ENABLED },
    });
    } finally {
      // A provider outage or unreadable file must not cost the user a credit —
      // they got nothing for it. (The burst count is deliberately kept.)
      if (!scanSucceeded) {
        try { await admin.rpc("refund_scan", { p_user: user.id }); } catch (_) { /* ignore */ }
      }
    }
  } catch (e) {
    // Provider error bodies can carry internal detail; keep them in the logs.
    console.error(`[scan-receipt] failed — ${String((e as Error)?.message ?? e)}`);
    return json({ error: "Could not scan this file. Please try again, or enter it by hand." }, 500);
  }
});
