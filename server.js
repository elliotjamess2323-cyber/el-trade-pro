const express = require("express");
const http = require("http");
const WebSocket = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

const SYMBOLS = (
  process.env.TD_SYMBOLS ||
  "EUR/USD,XAU/USD,BTC/USD,ETH/USD,BNB/USD,SOL/USD,XRP/USD"
)
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

// -------------------- CORS CONFIGURATION --------------------

const ALLOWED_ORIGINS = [
  "https://el-trade-pro.netlify.app"
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// -------------------- MARKET DATA --------------------

let tdSocket = null;
let reconnectTimer = null;

// -------------------- MARKET NEWS CACHE --------------------

const NEWS_CACHE_MS = 15 * 60 * 1000;

let newsCache = {
  updatedAt: null,
  items: []
};

let newsRefreshPromise = null;

function decodeXml(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function tag(item, name) {
  const re = new RegExp(
    "<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">",
    "i"
  );

  const match = item.match(re);

  return match ? decodeXml(match[1]) : "";
}

async function fetchRss(query, fallbackType) {
  const url =
    "https://news.google.com/rss/search?q=" +
    encodeURIComponent(query) +
    "&hl=id&gl=ID&ceid=ID:id";

  const response = await fetch(url, {
    headers: {
      "User-Agent": "EL-TRADE-PRO-News/1.0"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error("RSS upstream HTTP " + response.status);
  }

  const xml = await response.text();

  const chunks =
    xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || [];

  return chunks.map(item => {
    const title = tag(item, "title");
    const description = tag(item, "description");
    const link = tag(item, "link");
    const pubDate = tag(item, "pubDate");
    const source = tag(item, "source") || "Google News";

    const parsedDate = pubDate ? new Date(pubDate) : null;

    return {
      type: fallbackType,
      title,
      summary:
        description ||
        "Buka sumber untuk membaca informasi selengkapnya.",
      url: link,
      source,

      publishedAt:
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toISOString()
          : null,

      date:
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toLocaleString("id-ID", {
              timeZone: "Asia/Jakarta"
            })
          : "Waktu tidak tersedia"
    };
  }).filter(item => item.title && item.url);
}

// -------------------- REFRESH NEWS --------------------

async function refreshNews() {
  if (newsRefreshPromise) {
    return newsRefreshPromise;
  }

  newsRefreshPromise = (async () => {
    const forexQuery =
      "(forex OR currency OR Federal Reserve OR ECB OR Bank Indonesia OR dollar OR euro OR gold) when:7d";

    const cryptoQuery =
      "(Bitcoin OR Ethereum OR crypto OR cryptocurrency OR blockchain OR Solana OR XRP OR BNB) when:7d";

    const results = await Promise.allSettled([
      fetchRss(forexQuery, "forex"),
      fetchRss(cryptoQuery, "crypto")
    ]);

    const combined = [];

    for (const result of results) {
      if (result.status === "fulfilled") {
        combined.push(...result.value);
      } else {
        console.error(
          "News source error:",
          result.reason.message
        );
      }
    }

    const unique = new Map();

    for (const item of combined) {
      const key = item.url || item.title;

      if (!unique.has(key)) {
        unique.set(key, item);
      }
    }

    const items = [...unique.values()]
      .sort(
        (a, b) =>
          new Date(b.publishedAt || 0) -
          new Date(a.publishedAt || 0)
      )
      .slice(0, 40);

    if (items.length) {
      newsCache = {
        updatedAt: new Date().toISOString(),
        items
      };
    } else if (!newsCache.updatedAt) {
      throw new Error(
        "Semua sumber berita sedang tidak tersedia."
      );
    }

    return newsCache;
  })();

  try {
    return await newsRefreshPromise;
  } finally {
    newsRefreshPromise = null;
  }
}

// -------------------- API ROUTES --------------------

app.get("/", (req, res) => {
  res.json({
    name: "EL TRADE PRO Gateway",
    status:
      tdSocket && tdSocket.readyState === WebSocket.OPEN
        ? "connected"
        : "connecting",
    symbols: SYMBOLS,
    news: "/api/news"
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    clients: wss.clients.size,
    newsUpdatedAt: newsCache.updatedAt
  });
});

app.get("/api/news", async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    if (
      !newsCache.updatedAt ||
      Date.now() -
        new Date(newsCache.updatedAt).getTime() >
        NEWS_CACHE_MS
    ) {
      await refreshNews();
    }

    const category = String(
      req.query.category || "all"
    ).toLowerCase();

    const items =
      category === "all"
        ? newsCache.items
        : newsCache.items.filter(
            item => item.type === category
          );

    res.json({
      ok: true,
      updatedAt: newsCache.updatedAt,
      refreshIntervalMinutes: 15,
      count: items.length,
      items
    });

  } catch (error) {
    console.error(
      "News endpoint error:",
      error.message
    );

    res.status(503).json({
      ok: false,
      error: "Berita sementara tidak tersedia.",
      updatedAt: newsCache.updatedAt,
      items: newsCache.items
    });
  }
});

// Refresh berita setiap 15 menit.

setInterval(() => {
  refreshNews().catch(error =>
    console.error(
      "Scheduled news refresh:",
      error.message
    )
  );
}, NEWS_CACHE_MS);

// -------------------- TWELVE DATA PRICE GATEWAY --------------------

function broadcast(data) {
  const message = JSON.stringify(data);

  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

function connectTwelveData() {
  if (!API_KEY) {
    console.error(
      "TWELVE_DATA_API_KEY belum diatur."
    );
    return;
  }

  clearTimeout(reconnectTimer);

  tdSocket = new WebSocket(
    `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(API_KEY)}`
  );

  tdSocket.on("open", () => {
    console.log("Twelve Data connected.");

    tdSocket.send(JSON.stringify({
      action: "subscribe",
      params: {
        symbols: SYMBOLS.join(",")
      }
    }));

    broadcast({
      type: "status",
      status: "connected"
    });
  });

  tdSocket.on("message", raw => {
    try {
      const data = JSON.parse(raw.toString());

      if (data.event === "price") {
        broadcast({
          type: "price",
          symbol: data.symbol,
          price: Number(data.price),
          timestamp: data.timestamp || Date.now()
        });

      } else if (
        data.status ||
        data.event === "subscribe-status"
      ) {
        broadcast({
          type: "status",
          data
        });
      }

    } catch (error) {
      console.error(
        "Message error:",
        error.message
      );
    }
  });

  tdSocket.on("error", error => {
    console.error(
      "Twelve Data error:",
      error.message
    );
  });

  tdSocket.on("close", () => {
    console.log("Twelve Data disconnected.");

    broadcast({
      type: "status",
      status: "disconnected"
    });

    reconnectTimer = setTimeout(
      connectTwelveData,
      5000
    );
  });
}

// -------------------- WEBSOCKET CLIENT --------------------

wss.on("connection", socket => {
  socket.send(JSON.stringify({
    type: "status",
    status:
      tdSocket && tdSocket.readyState === WebSocket.OPEN
        ? "connected"
        : "connecting"
  }));
});

// -------------------- START SERVER --------------------

server.listen(PORT, () => {
  console.log(
    `EL TRADE PRO Gateway running on port ${PORT}`
  );

  refreshNews().catch(error =>
    console.error(
      "Initial news refresh:",
      error.message
    )
  );

  connectTwelveData();
});
