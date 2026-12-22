import { WebSocketServer, type WebSocket } from "ws";

export type Received = Record<string, unknown> & { type: string };

export interface FakeRelayOptions {
  orgIds?: string[] | null;
  productName?: string;
  accept?: (orgId: string) => boolean;
  refuseAuth?: boolean;
}

export async function fakeRelay({ orgIds = ["org1"], productName = "Widgets", accept = () => true, refuseAuth = false }: FakeRelayOptions = {}) {
  const received: Received[] = [];
  const sockets: WebSocket[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const send = (msg: object) => sockets.at(-1)?.send(JSON.stringify(msg));
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Received;
      received.push(msg);
      if (msg.type === "cli_auth") send(refuseAuth ? { type: "relay_auth_fail", reason: "no" } : { type: "relay_auth_ok" });
      if (msg.type === "cli_product_agent_hello" && orgIds) {
        send({ type: "relay_product_agent_hello", requestId: msg["requestId"], orgIds });
      }
      if (msg.type === "cli_product_agent_register") {
        const ok = accept(String(msg["orgId"]));
        const reply = { productName: ok ? productName : null, error: ok ? null : "not available" };
        send({ type: "relay_product_agent_registered", requestId: msg["requestId"], ...reply });
      }
    });
  });
  const { port } = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}`,
    received,
    send,
    of: (type: string) => received.filter((msg) => msg.type === type),
    drop: () => sockets.at(-1)?.terminate(),
    close: () => {
      sockets.forEach((socket) => socket.terminate());
      server.close();
    },
  };
}
