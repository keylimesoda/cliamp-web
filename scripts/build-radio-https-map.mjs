#!/usr/bin/env node
/**
 * Build public/radio-https-map.json by probing unique non-IP HTTP host:port
 * origins across the top Radio Browser stations (by clicks and by votes).
 *
 * Categories:
 *   - ok:   https://host[:port]/path succeeds (valid TLS + HTTP 2xx/3xx)
 *   - p443: https://host:port fails, but https://host/path (port 443) succeeds
 *   - bad:  neither works over valid TLS (hide in 0 ms on the client)
 */
import https from "node:https";
import net from "node:net";
import { writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../public/radio-https-map.json");
const API = "https://de1.api.radio-browser.info/json";
const CONCURRENCY = 80;
const TIMEOUT_MS = 4500;
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function isBareIp(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, "");
  return net.isIP(clean) !== 0;
}

function hostKeyFromUrl(u) {
  const host = u.hostname.toLowerCase();
  const port = u.port && u.port !== "80" && u.port !== "443" ? u.port : "";
  return port ? `${host}:${port}` : host;
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "cliamp-web-https-map/1.0" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function probeHttpsUrl(rawUrl, maxRedirects = 3) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let req = null;
    const timer = setTimeout(() => {
      if (req) req.destroy();
      done(false);
    }, TIMEOUT_MS);
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe(ok);
    };
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      return done(false);
    }
    if (u.protocol !== "https:") return done(false);

    req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: (u.pathname || "/") + u.search,
        method: "GET",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "*/*",
          Connection: "close",
        },
        timeout: TIMEOUT_MS,
        rejectUnauthorized: true,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        res.destroy();
        if (status >= 300 && status < 400 && loc && maxRedirects > 0) {
          try {
            const next = new URL(loc, rawUrl);
            if (next.protocol === "https:") {
              clearTimeout(timer);
              probeHttpsUrl(next.href, maxRedirects - 1).then(done);
              return;
            }
          } catch { /* fall through */ }
          return done(false);
        }
        done(status >= 200 && status < 400);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.on("error", () => done(false));
    req.end();
  });
}

async function probeEntry(entry) {
  const { key, url, hasCustomPort } = entry;
  const directHttps = "https://" + url.slice("http://".length);
  if (await probeHttpsUrl(directHttps)) {
    return { key, bucket: "ok" };
  }
  if (hasCustomPort) {
    try {
      const u = new URL(url);
      u.protocol = "https:";
      u.port = "";
      if (await probeHttpsUrl(u.href)) {
        return { key, bucket: "p443" };
      }
    } catch { /* ignore */ }
  }
  return { key, bucket: "bad" };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function loop() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, loop));
  return results;
}

async function main() {
  console.log("Fetching top Radio Browser stations (5000 by clicks + 2000 by votes)...");
  const [byClicks, byVotes] = await Promise.all([
    fetchJson(`${API}/stations/search?order=clickcount&reverse=true&hidebroken=true&limit=5000`),
    fetchJson(`${API}/stations/search?order=votes&reverse=true&hidebroken=true&limit=2000`),
  ]);

  const origins = new Map();
  for (const st of [...byClicks, ...byVotes]) {
    const raw = String(st.url_resolved || st.url || "").trim();
    if (!raw.startsWith("http://")) continue;
    let u;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (!u.hostname || isBareIp(u.hostname)) continue;
    if (u.username || u.password) continue;
    const key = hostKeyFromUrl(u);
    if (!origins.has(key)) {
      const hasCustomPort = Boolean(u.port && u.port !== "80" && u.port !== "443");
      origins.set(key, { key, url: u.href, hasCustomPort });
    }
  }

  const list = [...origins.values()];
  console.log(`Probing ${list.length} unique non-IP HTTP origins (concurrency=${CONCURRENCY}, timeout=${TIMEOUT_MS}ms)...`);
  const t0 = Date.now();
  const probed = await runPool(list, CONCURRENCY, probeEntry);
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  const ok = [];
  const p443 = [];
  const bad = [];
  for (const r of probed) {
    if (r.bucket === "ok") ok.push(r.key);
    else if (r.bucket === "p443") p443.push(r.key);
    else bad.push(r.key);
  }
  ok.sort();
  p443.sort();
  bad.sort();

  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    ok,
    p443,
    bad,
  };
  await writeFile(OUT_PATH, JSON.stringify(payload) + "\n", "utf8");
  console.log(
    `Done in ${elapsed}s -> ${OUT_PATH}: ok=${ok.length}, p443=${p443.length}, bad=${bad.length} (${Buffer.byteLength(JSON.stringify(payload))} bytes)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
