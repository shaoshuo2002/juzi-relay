/**
 * juzi-relay — xn·橘汁二进制请求中转（Railway / Node 版）
 *
 * 逻辑照搬 Cloudflare Worker 版（~/workspace/juzi-relay-pages/_worker.js）：
 *   - POST JSON { token, url, headers, bodyBase64 } → 还原二进制转发到
 *     https 且路径以 /api/ 开头的上游 → 返回 { status, contentType, bodyBase64 }
 *   - GET /seg/ 分片/密钥代理（带 token，目标 http(s)）
 *   - GET /pl/  HLS 清单代理（带 token，把分片行改写成 /seg/ 形式）
 *   - GET /（及其它非 POST）→ 405 "juzi-relay: POST only"
 *   - token 错误 → 403 "juzi-relay: forbidden"
 *
 * 只用 Node 内置模块（http / stream），上游请求用 Node 18+ 全局 fetch。
 * 监听 process.env.PORT || 3000，0.0.0.0（Railway 注入 PORT）。
 */

const http = require("http");
const { Readable } = require("stream");

const TOKEN = "juzi-forward-relay-v1";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function b64urlDecode(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  // Buffer.from 对非法 base64 不抛错，这里校验字符集以对应 Worker 版 atob 抛错 → 400
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error("bad base64");
  return Buffer.from(s, "base64").toString("binary");
}

function b64urlEncode(s) {
  return Buffer.from(String(s || ""), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function segWrapAbs(origin, abs, isKey) {
  return (
    origin +
    "/seg/" +
    (isKey ? "k.key" : "s.ts") +
    "?t=" +
    TOKEN +
    "&u=" +
    b64urlEncode(abs) +
    (isKey ? "&ct=key" : "")
  );
}

function sendText(res, status, text, headers) {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, Object.assign({ "Content-Type": "text/plain; charset=utf-8", "Content-Length": body.length }, headers || {}));
  res.end(body);
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": body.length });
  res.end(body);
}

// Railway 在反向代理之后，origin 要按转发头还原，否则 /pl/ 改写出的 /seg/ 地址会错
function requestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || "http";
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return proto + "://" + host;
}

// 诊断日志：只记上游 host+path 和错误信息，不记 query/headers/body/token
function targetLabel(target) {
  try {
    const u = new URL(target);
    return u.host + u.pathname;
  } catch (e) {
    return "(bad url)";
  }
}

function errLabel(e) {
  if (!e) return "unknown error";
  let s = (e.name || "Error") + ": " + (e.message || String(e));
  const c = e.cause;
  if (c) {
    s += " cause=" + (c.code || c.name || "Error");
    if (c.message && c.message !== e.message) s += " (" + c.message + ")";
    if (c.errno !== undefined) s += " errno=" + c.errno;
    if (c.syscall) s += " syscall=" + c.syscall;
  }
  return s;
}

function logUpstreamFail(kind, target, e) {
  console.log("[juzi-relay] " + kind + " FAIL " + targetLabel(target) + " " + errLabel(e));
}

function logUpstreamOk(kind, target, status) {
  console.log("[juzi-relay] " + kind + " OK " + targetLabel(target) + " upstream=" + status);
}

// 模块传来的 header 值可能含中文等非 Latin-1 字符（如 publicParams），Node fetch 会抛 ByteString 错误。
// 不能 percent 编码：上游按原始值验签名/校验，编码后会回 567。
// 改法：含非 Latin-1 字符的值整体转成 UTF-8 字节的 Latin-1 映射字符串，
// ByteString 检查通过，线上发出的就是原始 UTF-8 字节，上游按 UTF-8 解码可还原中文。
// 纯 ASCII/Latin-1 值不动。
function sanitizeHeaderValue(value) {
  if (typeof value !== "string") return value;
  for (const ch of value) {
    if (ch.codePointAt(0) > 255) {
      return Buffer.from(value, "utf8").toString("latin1");
    }
  }
  return value;
}

// 逐个处理转发 headers；被转换的只记名字和原长度，不记值
function sanitizeHeaders(headers, kind) {
  const out = {};
  for (const k of Object.keys(headers)) {
    const v = headers[k];
    const sv = sanitizeHeaderValue(v);
    if (sv !== v) {
      console.log("[juzi-relay] header utf8 " + kind + " " + k + " len=" + String(v).length);
    }
    out[k] = sv;
  }
  return out;
}

/* 分片代理（GET /seg/）：拉上游分片/密钥并纠正 Content-Type，支持 Range。 */
async function segProxy(req, res, url) {
  if (url.searchParams.get("t") !== TOKEN) {
    return sendText(res, 403, "juzi-relay: forbidden");
  }
  let target = "";
  try {
    target = b64urlDecode(url.searchParams.get("u") || "");
  } catch (e) {
    return sendText(res, 400, "juzi-relay: bad target");
  }
  if (!/^https?:\/\/[^/]+/.test(target)) {
    return sendText(res, 403, "juzi-relay: url not allowed");
  }
  const rawHeaders = { "User-Agent": UA };
  if (req.headers.range) rawHeaders["Range"] = req.headers.range;
  const headers = sanitizeHeaders(rawHeaders, "seg");

  let upstream;
  try {
    upstream = await fetch(target, { method: "GET", redirect: "follow", headers });
  } catch (e) {
    logUpstreamFail("seg", target, e);
    return sendText(res, 502, "juzi-relay: upstream fetch failed");
  }
  logUpstreamOk("seg", target, upstream.status);

  if (url.searchParams.get("m") === "probe") {
    try { if (upstream.body) await upstream.body.cancel(); } catch (e) {}
    res.writeHead(upstream.status);
    return res.end();
  }

  const outHeaders = {
    "Content-Type": url.searchParams.get("ct") === "key" ? "application/octet-stream" : "video/MP2T",
  };
  const len = upstream.headers.get("content-length");
  if (len) outHeaders["Content-Length"] = len;
  const crange = upstream.headers.get("content-range");
  if (crange) outHeaders["Content-Range"] = crange;
  const accept = upstream.headers.get("accept-ranges");
  if (accept) outHeaders["Accept-Ranges"] = accept;

  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) return res.end();
  Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
}

/* 清单代理（GET /pl/）：拉 HLS 清单，把分片/密钥 URI 改写成 /seg/ 形式。 */
async function playlistProxy(req, res, url) {
  if (url.searchParams.get("t") !== TOKEN) {
    return sendText(res, 403, "juzi-relay: forbidden");
  }
  let target = "";
  try {
    target = b64urlDecode(url.searchParams.get("u") || "");
  } catch (e) {
    return sendText(res, 400, "juzi-relay: bad target");
  }
  if (!/^https?:\/\/[^/]+/.test(target)) {
    return sendText(res, 403, "juzi-relay: url not allowed");
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "GET",
      redirect: "follow",
      headers: sanitizeHeaders({ "User-Agent": UA }, "pl"),
    });
  } catch (e) {
    logUpstreamFail("pl", target, e);
    return sendText(res, 502, "juzi-relay: upstream fetch failed");
  }
  logUpstreamOk("pl", target, upstream.status);
  if (upstream.status !== 200) {
    return sendText(res, 502, "juzi-relay: upstream status " + upstream.status);
  }
  const text = await upstream.text();
  if (text.indexOf("#EXTM3U") !== 0) {
    return sendText(res, 502, "juzi-relay: upstream not a playlist");
  }

  const origin = requestOrigin(req);
  const base = upstream.url || target;
  const lines = text.split(/\r?\n/);
  const out = [];
  let segCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.indexOf("#EXT-X-KEY") === 0 || t.indexOf("#EXT-X-MAP") === 0) {
      out.push(
        t.replace(/URI="([^"]+)"/, function (m, u) {
          let abs = u;
          try { abs = new URL(u, base).href; } catch (e) {}
          return 'URI="' + segWrapAbs(origin, abs, true) + '"';
        })
      );
    } else if (t.charAt(0) === "#") {
      out.push(t);
    } else {
      let abs = t;
      try { abs = new URL(t, base).href; } catch (e) {}
      segCount++;
      out.push(segWrapAbs(origin, abs, false));
    }
  }
  if (!segCount) {
    return sendText(res, 502, "juzi-relay: playlist has no segments");
  }
  const body = Buffer.from(out.join("\n") + "\n", "utf8");
  res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": body.length });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/* POST API 管道：JSON {token,url,headers,bodyBase64} → 二进制转发 → JSON 响应。 */
async function apiRelay(req, res) {
  let payload;
  try {
    const raw = await readBody(req);
    payload = JSON.parse(raw.toString("utf8"));
  } catch (e) {
    return sendText(res, 400, "juzi-relay: bad json");
  }

  if (!payload || payload.token !== TOKEN) {
    return sendText(res, 403, "juzi-relay: forbidden");
  }

  const target = String(payload.url || "");
  if (!/^https:\/\/[^/]+\/api\//.test(target)) {
    return sendText(res, 403, "juzi-relay: url not allowed");
  }

  const method = payload.method === "GET" ? "GET" : "POST";
  // 转发模块给的 headers；去掉会让 Node fetch 报错/串话的几个，
  // 含中文等非 Latin-1 字符的值转 UTF-8 字节映射（见 sanitizeHeaders）
  const rawHeaders = {};
  const src = payload.headers || {};
  for (const k of Object.keys(src)) {
    const lk = k.toLowerCase();
    if (lk === "host" || lk === "content-length" || lk === "connection") continue;
    rawHeaders[k] = src[k];
  }
  const headers = sanitizeHeaders(rawHeaders, "api");
  const init = { method, headers, redirect: "follow" };
  if (method === "POST" && typeof payload.bodyBase64 === "string" && payload.bodyBase64.length > 0) {
    init.body = Buffer.from(payload.bodyBase64, "base64");
  }

  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (e) {
    logUpstreamFail("api", target, e);
    return sendJson(res, 200, {
      status: 502,
      error: "upstream fetch failed: " + (e && e.message ? e.message : String(e)),
      bodyBase64: "",
    });
  }

  logUpstreamOk("api", target, upstream.status);
  const buf = Buffer.from(await upstream.arrayBuffer());
  return sendJson(res, 200, {
    status: upstream.status,
    contentType: upstream.headers.get("content-type") || "",
    bodyBase64: buf.toString("base64"),
  });
}

const server = http.createServer((req, res) => {
  (async () => {
    const url = new URL(req.url, requestOrigin(req));
    if (req.method === "GET" && url.pathname.indexOf("/seg/") === 0) {
      return segProxy(req, res, url);
    }
    if (req.method === "GET" && url.pathname.indexOf("/pl/") === 0) {
      return playlistProxy(req, res, url);
    }
    if (req.method !== "POST") {
      return sendText(res, 405, "juzi-relay: POST only");
    }
    return apiRelay(req, res);
  })().catch((e) => {
    if (!res.headersSent) sendText(res, 502, "juzi-relay: internal error");
    else res.destroy();
  });
});

const port = process.env.PORT || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log("juzi-relay listening on 0.0.0.0:" + port);
});
