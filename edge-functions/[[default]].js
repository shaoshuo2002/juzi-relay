// juzi-relay EdgeOne Edge Function (adapted export only, logic unchanged from Cloudflare Worker)
const UPSTREAM = "https://juziappcc.hzhcbkj.cn";
const TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjoyMDMwODcsIm9sZCI6bnVsbCwiZXhwIjoxNzkyNDQ0NTMyfQ.q6KzZ4rPZ1gMvI9rZ1j2rN2O1m9Y1j3Q4aW5s6d7f8g";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.3 Mobile/15E148 Safari/604.1";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function onRequest(context) {
  return handle(context.request);
}

async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    // media proxy: /seg/<path> or /pl/<path>
    if (path.startsWith("/seg/") || path.startsWith("/pl/")) {
      const rest = path.replace(/^\/(seg|pl)\//, "");
      const target = "https://" + rest + url.search;
      try {
        const r = await fetch(target, { headers: { "User-Agent": UA } });
        const h = new Headers(r.headers);
        h.set("Access-Control-Allow-Origin", "*");
        h.delete("content-length");
        h.delete("content-encoding");
        return new Response(r.body, { status: r.status, headers: h });
      } catch (e) {
        return new Response("seg error: " + e.message, { status: 502, headers: CORS });
      }
    }

    if (request.method !== "POST") {
      return new Response("juzi-relay: POST only", { headers: CORS });
    }

    let body;
    try { body = await request.json(); } catch { body = {}; }
    const apiPath = body.path || "/api/v2/search";
    const params = body.params || {};

    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) form.append(k, String(v));
    }

    try {
      const r = await fetch(UPSTREAM + apiPath, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": UA,
          "Authorization": "Bearer " + TOKEN,
          "Referer": "https://juziappcc.hzhcbkj.cn/",
          "Origin": "https://juziappcc.hzhcbkj.cn",
          "Accept": "application/json, text/plain, */*",
        },
        body: form.toString(),
      });
      const text = await r.text();
      return new Response(text, {
        status: r.status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
      });
    } catch (e) {
      return new Response(JSON.stringify({ code: -1, msg: "relay error: " + e.message }), {
        status: 502, headers: { "Content-Type": "application/json", ...CORS },
      });
    }
}
