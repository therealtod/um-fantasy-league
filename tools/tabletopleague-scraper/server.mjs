#!/usr/bin/env node
/**
 * HTTP wrapper around `scrape-match.mjs`'s single-match scrape, so this repo's
 * backend can import a match by URL instead of an operator running the CLI and
 * pasting JSON.
 *
 * It exists as a separate Node process for one reason: a tabletopleague.com match
 * page streams in behind placeholders and renders its date client-side, so
 * reading one needs a real browser (see the README's "Why a headless browser,
 * not curl"). The backend has no headless
 * browser, and running a real browser is a different deployment shape
 * entirely from the backend's own runtime image -- so the browser lives
 * here and the backend talks to it over HTTP.
 *
 * Docker is only how this reaches the VPS; it is a plain Node process and runs
 * the same way without a container:
 *
 *   npm install && npx playwright install chromium   # once
 *   npm run serve
 *
 * Routes:
 *   GET  /health         -> {"status":"UP"}
 *   POST /scrape/match   {"url": "..."} -> the scrapeOne() result verbatim;
 *                        502 {"error"} if the page could not be read whole,
 *                        503 {"error"} if other imports used up its time
 *
 * Environment:
 *   SCRAPER_HOST   bind address (default 127.0.0.1 -- loopback, not the world)
 *   SCRAPER_PORT   port (default 3000)
 *   SCRAPER_DELAY_MS  politeness delay enforced between scrapes (default 1500)
 */

import { createServer } from "node:http";
import { chromium } from "playwright";
import { SITE_ORIGIN, sleep } from "./lib.mjs";
import { SCRAPE_BUDGET_MS, scrapeOne } from "./scrape-match.mjs";

const HOST = process.env.SCRAPER_HOST ?? "127.0.0.1";
const PORT = Number(process.env.SCRAPER_PORT ?? 3000);
const DELAY_MS = Number(process.env.SCRAPER_DELAY_MS ?? 1500);

/** Largest request body we'll buffer. A `{"url": "..."}` object is a few hundred bytes. */
const MAX_BODY_BYTES = 8 * 1024;

const ALLOWED_HOST = new URL(SITE_ORIGIN).host;

/**
 * Only public match *detail* pages are fetchable through this server.
 *
 * The CLI's etiquette (README, "Scope and etiquette") is that these tools never
 * touch the site's own `/api/**` routes or anything robots.txt disallows. A
 * server taking a URL from a caller could trivially become a general-purpose
 * fetcher for anything the container can reach, so that etiquette is enforced
 * here as a check rather than left as a convention -- host must be the site,
 * path must be `/o/<org>/<competition>/matches/<id>`.
 */
function validateMatchUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: "url is not a valid absolute URL" };
  }
  if (url.protocol !== "https:") {
    return { error: "url must be https" };
  }
  if (url.host !== ALLOWED_HOST) {
    return { error: `url host must be ${ALLOWED_HOST}` };
  }
  if (!/^\/o\/[^/]+\/[^/]+\/matches\/[0-9a-f-]{8,}\/?$/i.test(url.pathname)) {
    return { error: "url must be a match detail page: /o/<org>/<competition>/matches/<id>" };
  }
  return { url: url.toString() };
}

// --- Browser lifecycle -----------------------------------------------------
// One browser for the process lifetime rather than one per request: launching
// Chromium costs far more than the scrape itself. Launched lazily so the
// container is healthy (and cheap) before the first import.

let browserPromise = null;

async function getBrowser() {
  if (browserPromise) {
    const browser = await browserPromise;
    if (browser.isConnected()) return browser;
    // Chromium died (OOM-killed, crashed). Drop it and launch a fresh one
    // rather than handing back a dead handle for every later request.
    browserPromise = null;
  }
  // --disable-dev-shm-usage: Docker's default /dev/shm is 64MB, too small for
  // Chromium's renderer/compositor shared-memory buffers on a memory-tight
  // host. Starved rather than OOM-killed, the renderer just stalls forever
  // instead of crashing -- browser.isConnected() above stays true, so
  // without this flag a stall never triggers the respawn path and every
  // scrape hangs until the caller's own timeout.
  browserPromise = chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
  return browserPromise;
}

// --- Request queue ---------------------------------------------------------
// Scrapes run strictly one at a time with the CLI's politeness delay between
// them. This is someone else's production database (README again), and
// concurrent tabs would also multiply this container's memory footprint.

let queue = Promise.resolve();
let lastScrapeEndedAt = 0;

function enqueue(task) {
  const run = queue.then(task, task);
  // Keep the chain alive after a rejection: the caller owns this error.
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Least time worth starting a scrape with. A healthy host reads a match in a few
 * seconds; a starved one needs far longer, and starting with less than this mostly
 * just costs the site a page load whose result arrives after the caller gave up.
 */
const MIN_SCRAPE_MS = 20_000;

/** The scraper is busy rather than broken: answered with 503, not 502. */
class ScraperBusyError extends Error {}

/**
 * `deadline` is when the caller's budget runs out (epoch ms), counted from the
 * request's arrival -- so the queue, the politeness delay and a cold browser
 * launch all spend it. `signal` aborts once the caller has hung up: a scrape
 * still queued is skipped, and one in progress has its page closed, rather than
 * either holding the one-at-a-time queue for a response nobody will read.
 */
async function scrapeQueued(url, { deadline, signal }) {
  return enqueue(async () => {
    const gaveUp = () => new ScraperBusyError("the caller gave up while this scrape was queued");
    if (signal.aborted) throw gaveUp();
    const sinceLast = Date.now() - lastScrapeEndedAt;
    if (lastScrapeEndedAt > 0 && sinceLast < DELAY_MS) {
      await sleep(DELAY_MS - sinceLast);
    }
    if (signal.aborted) throw gaveUp();
    const browser = await getBrowser();
    const left = deadline - Date.now();
    if (left < MIN_SCRAPE_MS) {
      throw new ScraperBusyError(
        `the scraper spent ${Math.round((SCRAPE_BUDGET_MS - left) / 1000)}s ` +
          "busy with another import before it could start this one -- try again",
      );
    }
    const page = await browser.newPage();
    const closePage = () => page.close().catch(() => {});
    signal.addEventListener("abort", closePage, { once: true });
    try {
      return await scrapeOne(page, url, { deadline });
    } finally {
      signal.removeEventListener("abort", closePage);
      await closePage();
      lastScrapeEndedAt = Date.now();
    }
  });
}

// --- HTTP ------------------------------------------------------------------

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  // The budget runs from arrival: see scrapeQueued.
  const deadline = Date.now() + SCRAPE_BUDGET_MS;
  const path = (req.url ?? "/").split("?")[0];

  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { status: "UP" });
    return;
  }

  if (req.method !== "POST" || path !== "/scrape/match") {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (err) {
    sendJson(res, 400, { error: `invalid JSON body: ${err.message}` });
    return;
  }

  const { url, error } = validateMatchUrl(payload?.url ?? "");
  if (error) {
    sendJson(res, 400, { error });
    return;
  }

  // Closed before we finished writing: the caller (the backend, past its own
  // timeout) has hung up.
  const hungUp = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) hungUp.abort();
  });

  try {
    console.log(`scraping ${url}`);
    const result = await scrapeQueued(url, { deadline, signal: hungUp.signal });
    sendJson(res, 200, result);
  } catch (err) {
    // A page that never finished loading, a match read incomplete, or selector
    // drift -- surface the message so the backend can name it to the admin
    // rather than reporting a bare 500.
    console.error(`scrape failed for ${url}:`, err.message);
    if (res.destroyed) return;
    const status = err instanceof ScraperBusyError ? 503 : 502;
    sendJson(res, status, { error: `scrape failed: ${err.message}` });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`tabletopleague scraper listening on http://${HOST}:${PORT}`);
});

async function shutdown(signal) {
  console.log(`\n${signal} received, shutting down`);
  server.close();
  if (browserPromise) {
    await (await browserPromise).close().catch(() => {});
  }
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
