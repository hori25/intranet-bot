const net = require("net");

// Forward local port 55922 -> 55920 (observed AhnLab StSess listening on 55920)
const LISTEN_HOST = process.env.PROXY_LISTEN_HOST || "127.0.0.1";
const LISTEN_PORT = Number(process.env.PROXY_LISTEN_PORT || 55922);
const TARGET_HOST = process.env.PROXY_TARGET_HOST || "127.0.0.1";
const TARGET_PORT = Number(process.env.PROXY_TARGET_PORT || 55920);

const server = net.createServer((client) => {
  const upstream = net.connect(TARGET_PORT, TARGET_HOST);

  client.on("error", () => {});
  upstream.on("error", () => {
    try {
      client.destroy();
    } catch {}
  });

  client.pipe(upstream);
  upstream.pipe(client);
});

server.on("error", (err) => {
  console.error("[proxy] error:", err.message);
  process.exit(1);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[proxy] ${LISTEN_HOST}:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT}`);
});




