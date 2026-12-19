// juzi-relay: binary relay. Client POSTs raw protobuf body + headers; we forward to upstream with fixed token.
// EdgeOne Edge Function adaptation: only the export wrapper changed (onRequest), logic unchanged.
const UPSTREAM = "https://juziappcc.hzhcbkj.cn";
const TOKEN = "juzi-forward-relay-v1";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.3 Mobile/15E148 Safari/604.1";

function rewriteMediaUrls(buf, selfBase) {
  const dec = new TextDecoder("latin1");
  let s = dec.decode(buf);
  // absolute http(s) media urls -> proxied via /seg/ (segments) or /pl/ (playlist), keep host+path
  s = s.replace(/https?:\/\/([^\s"'<>]+?\.(?:ts|m4s|mp4|m3u8)(?:\?[^\s"'<>]*)?)/gi, (m, rest) => {
    const kind = /\.m3u8/i.test(rest) ? "pl" : "seg";
    return selfBase + "/" + kind + "/" + rest;
  });
  return new TextEncoder().encode(s);
}

async function segProxy(request, url) {
  const kind = url.pathname.startsWith("/pl/") ? "pl" : "seg";
  const rest = url.pathname.slice(kind.length + 2); // host/path
  const target = "https://" + rest + url.search;
  const r = await fetch(target, {
    headers: {
      "User-Agent": UA,
      "Referer": "https://juziappcc.hzhcbkj.cn/",
      ...(request.headers.get("Range") ? { "Range": request.headers.get("Range") } : {}),
    },
  });
  const h = new Headers(r.headers);
  h.set("Access-Control-Allow-Origin", "*");
  h.delete("content-length");
  h.delete("content-encoding");
  if (kind === "pl" || /\.m3u8/i.test(url.pathname)) {
    const buf = await r.arrayBuffer();
    const selfBase = url.origin;
    let text = new TextDecoder().decode(buf);
    // rewrite absolute urls first
    text = new TextDecoder("latin1").decode(rewriteMediaUrls(new TextEncoder().encode(text), selfBase));
    // rewrite relative segment lines
    const base = target.slice(0, target.lastIndexOf("/") + 1); // https://host/dir/
    text = text.split(/\r?\n/).map(line => {
      const t = line.trim();
      if (!t || t.startsWith("#")) return line;
      if (/^https?:\/\//i.test(t)) return line; // already rewritten
      const abs = new URL(t, base).href;
      const k2 = /\.m3u8/i.test(abs) ? "pl" : "seg";
      return selfBase + "/" + k2 + "/" + abs.replace(/^https?:\/\//, "");
    }).join("\n");
    h.set("Content-Type", "application/vnd.apple.mpegurl");
    return new Response(text, { status: r.status, headers: h });
  }
  return new Response(r.body, { status: r.status, headers: h });
}

export async function onRequest(context) {
    const request = context.request;
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "*",
      }});
    }
    if (url.pathname.startsWith("/seg/") || url.pathname.startsWith("/pl/")) {
      try { return await segProxy(request, url); }
      catch (e) { return new Response("seg error: " + e.message, { status: 502, headers: { "Access-Control-Allow-Origin": "*" } }); }
    }
    if (request.method !== "POST") {
      return new Response("juzi-relay: POST only", { headers: { "Access-Control-Allow-Origin": "*" } });
    }
    if (request.headers.get("x-relay-token") !== TOKEN) {
      return new Response(JSON.stringify({ code: 401, msg: "bad relay token" }), {
        status: 401, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
    const apiPath = request.headers.get("x-api-path") || "/api/v2/search";
    const ct = request.headers.get("x-content-type") || "application/x-protobuf";
    const body = await request.arrayBuffer();
    try {
      const r = await fetch(UPSTREAM + apiPath, {
        method: "POST",
        headers: {
          "Content-Type": ct,
          "User-Agent": UA,
          "Accept": "*/*",
          "Referer": "https://juziappcc.hzhcbkj.cn/",
          "Origin": "https://juziappcc.hzhcbkj.cn",
          "app-version": request.headers.get("x-app-version") || "1.0.0",
          "device-id": request.headers.get("x-device-id") || "",
          "device-type": request.headers.get("x-device-type") || "ios",
          "Authorization": request.headers.get("x-authorization") || "",
        },
        body,
      });
      const buf = await r.arrayBuffer();
      const out = rewriteMediaUrls(buf, url.origin);
      const h = new Headers();
      h.set("Access-Control-Allow-Origin", "*");
      h.set("Content-Type", r.headers.get("Content-Type") || "application/octet-stream");
      h.set("x-upstream-status", String(r.status));
      return new Response(out, { status: 200, headers: h });
    } catch (e) {
      return new Response(JSON.stringify({ code: -1, msg: "relay error: " + e.message }), {
        status: 502, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
}
