const express = require("express");
const http = require("http");
const WebSocket = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const SYMBOLS = (process.env.TD_SYMBOLS || "EUR/USD,BTC/USD")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

let tdSocket = null;
let reconnectTimer = null;
let heartbeatTimer = null;

app.get("/", (req, res) => {
  res.json({
    name: "EL TRADE PRO Gateway",
    status: tdSocket && tdSocket.readyState === WebSocket.OPEN
      ? "connected"
      : "connecting",
    symbols: SYMBOLS
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true, clients: wss.clients.size });
});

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
    console.error("TWELVE_DATA_API_KEY belum diatur.");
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
      params: { symbols: SYMBOLS.join(",") }
    }));

    broadcast({ type: "status", status: "connected" });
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
      } else if (data.status || data.event === "subscribe-status") {
        broadcast({ type: "status", data });
      }
    } catch (error) {
      console.error("Message error:", error.message);
    }
  });

  tdSocket.on("error", error => {
    console.error("Twelve Data error:", error.message);
  });

  tdSocket.on("close", () => {
    console.log("Twelve Data disconnected.");
    broadcast({ type: "status", status: "disconnected" });
    reconnectTimer = setTimeout(connectTwelveData, 5000);
  });
}

wss.on("connection", socket => {
  socket.send(JSON.stringify({
    type: "status",
    status: tdSocket && tdSocket.readyState === WebSocket.OPEN
      ? "connected"
      : "connecting"
  }));
});

server.listen(PORT, () => {
  console.log(`EL TRADE PRO Gateway running on port ${PORT}`);
  connectTwelveData();
});
