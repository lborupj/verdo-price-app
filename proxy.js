#!/usr/bin/env node
/**
 * proxy.js — Tiny CORS proxy for the Verdo electricity price API.
 *
 * Runs on localhost, forwards ?url= to the target server with a browser-like
 * User-Agent, and returns the response with Access-Control-Allow-Origin: *
 * so a static frontend can call it without CORS errors.
 *
 * Usage:
 *   node proxy.js                 # listens on http://localhost:8080
 *   PORT=9000 node proxy.js       # custom port
 *
 * Then set PROXY_URL = "http://localhost:8080/proxy" in app.js.
 */

const http = require("http");
const https = require("https");
const { parse } = require("url");

const PORT = parseInt(process.env.PORT || "8080", 10);
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

const request = (urlStr, headers) =>
  new Promise((resolve, reject) => {
    const parsed = parse(urlStr);
    const isHttps = parsed.protocol === "https:";
    const opts = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.path || "/",
      method: "GET",
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        ...headers,
      },
    };
    const req = (isHttps ? https : http).request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on("error", reject);
    req.end();
  });

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, user-agent",
};

const server = http.createServer(async (req, res) => {
  const parsed = parse(req.url, true);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  // Forward Host header as the target host so upstream servers accept it
  const forwardHost = parsed.query.url ? parse(parsed.query.url).hostname : null;

  // Health check
  if (parsed.pathname === "/health" || parsed.pathname === "/") {
    res.writeHead(200, { ...corsHeaders, "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  // Health check
  if (parsed.pathname === "/health" || parsed.pathname === "/") {
    res.writeHead(200, { ...corsHeaders, "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  // Only proxy /proxy
  if (parsed.pathname !== "/proxy") {
    res.writeHead(404, { ...corsHeaders, "Content-Type": "text/plain" });
    res.end("not found");
    return;
  }

  const target = parsed.query.url;
  if (!target) {
    res.writeHead(400, { ...corsHeaders, "Content-Type": "text/plain" });
    res.end("usage: /proxy?url=<target>");
    return;
  }

  try {
    const { status, headers, body } = await request(target, forwardHost ? { host: forwardHost } : {});
    const allowList = [
      "content-type",
      "content-length",
      "date",
      "etag",
      "cache-control",
      "vary",
    ];
    const outHeaders = {
      ...corsHeaders,
      ...Object.fromEntries(
        Object.entries(headers).filter(([k]) =>
          allowList.includes(k.toLowerCase())
        )
      ),
    };
    res.writeHead(status, outHeaders);
    res.end(body);
  } catch (err) {
    res.writeHead(502, { ...corsHeaders, "Content-Type": "text/plain" });
    res.end("proxy error: " + err.message);
  }
});

server.listen(PORT, () => {
  console.log(`CORS proxy listening on http://localhost:${PORT}`);
  console.log(`  Try: curl "http://localhost:${PORT}/health"`);
  console.log(
    `  Set PROXY_URL = "http://localhost:${PORT}/proxy" in app.js`
  );
});
