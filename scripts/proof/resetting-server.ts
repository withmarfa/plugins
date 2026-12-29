import { createServer, type RequestListener, type Server } from "node:http";
import type { Socket } from "node:net";

// Resetting a socket whose own `end()` is pending fails with EINVAL on Node 22 and 26, and the socket then never closes.
function drop(socket: Socket): void {
  if (socket.writableEnded && !socket.writableFinished) socket.destroy();
  else socket.resetAndDestroy();
}

// macOS 27 keeps the port of the side that closes a connection first for 30 s (twice `net.inet.tcp.msl`), out of 16,384 for the whole machine. A reset keeps none.
export function createResettingServer(listener: RequestListener): Server {
  const server = createServer(listener);
  const open = new Set<Socket>();
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    // Ahead of Node's own listener, which closes the socket.
    socket.prependListener("end", () => {
      drop(socket);
    });
  });
  server.closeAllConnections = () => {
    for (const socket of open) drop(socket);
  };
  return server;
}
