import http from "node:http";

export type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };

export interface ModelRequest {
  tools: string[];
  raw: string;
}

export interface StubModel {
  url: string;
  requests: ModelRequest[];
  close: () => void;
}

function stream(res: http.ServerResponse, turn: number, model: string, blocks: Block[]): void {
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const usage = { input_tokens: 1, output_tokens: 1 };
  send("message_start", {
    message: { id: `msg_${turn}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  blocks.forEach((block, index) => {
    const isText = block.type === "text";
    send("content_block_start", {
      index,
      content_block: isText ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${turn}_${index}`, name: block.name, input: {} },
    });
    send("content_block_delta", {
      index,
      delta: isText ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
    });
    send("content_block_stop", { index });
  });
  const stopReason = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
  send("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
}

export async function stubModel(script: Block[][]): Promise<StubModel> {
  const requests: ModelRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const body = JSON.parse(raw) as { model: string; tools?: { name: string }[] };
      requests.push({ tools: (body.tools ?? []).map((tool) => tool.name), raw });
      stream(res, requests.length, body.model, script[Math.min(requests.length - 1, script.length - 1)]!);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests, close: () => server.close() };
}
