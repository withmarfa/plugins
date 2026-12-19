import { createSocket } from "node:dgram";
import process from "node:process";
import { once } from "node:events";
import { connect } from "node:tls";

const deadline = globalThis.AbortSignal.timeout(5000);
const socket = connect({
  host: "127.0.0.1",
  servername: "localhost",
  port: Number(process.env.TLS_PORT),
  ca: process.env.CA,
  signal: deadline,
});
const [reply] = await once(socket, "data", { signal: deadline });
if (!socket.authorized || String(reply) !== "verified")
  throw new Error("TLS exchange failed");
socket.end();
const udp = createSocket("udp4");
try {
  udp.connect(Number(process.env.UDP_PORT), "127.0.0.1");
  // The Linux sandbox refuses internet datagrams, whose address it cannot check.
  if (process.platform === "linux") {
    const [error] = await once(udp, "error", { signal: deadline });
    if (error.code !== "EPERM") throw error;
  } else {
    await once(udp, "connect", { signal: deadline });
    const received = once(udp, "message", { signal: deadline });
    udp.send("hello");
    const [message] = await received;
    if (String(message) !== "hello") throw new Error("UDP echo failed");
  }
} finally {
  udp.close();
}
