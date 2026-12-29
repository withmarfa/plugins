import { createServer, type RequestListener, type Server } from "node:http";
import type { Socket } from "node:net";

// macOS 27 keeps the port of the side that closes a connection first for 30 s (`net.inet.tcp.msl`), out of 16,384 for the whole machine. A reset keeps none.
export function createResettingServer(listener: RequestListener): Server {
  const server = createServer(listener);
  const open = new Set<Socket>();
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    // Ahead of Node's own listener, which closes the socket.
    socket.prependListener("end", () => socket.resetAndDestroy());
  });
  server.closeAllConnections = () => {
    for (const socket of open) socket.resetAndDestroy();
  };
  return server;
}
