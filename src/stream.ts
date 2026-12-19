import type { StreamMessage } from "./types.ts";

export class StreamReadError extends Error {}

interface Frame {
  event: string;
  data: StreamMessage & { retry_ms: number; error?: string; message?: string };
}

// Parse complete frames only. A disconnect in the middle of a frame is not a delivery.
export async function* readEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let pending = "";
  let event = "message";
  let data = "";
  while (true) {
    const { value, done } = await reader.read().catch(cause => {
      throw new StreamReadError("SSE read failed", { cause });
    });
    if (done) return;
    const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
    pending = lines.pop()!;
    if (pending.length > 65536) throw new Error("SSE line too long");
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      if (line.length + data.length > 65536) throw new Error("SSE frame too large");
      if (line === "") {
        if (data) {
          const payload = JSON.parse(data);
          if (!payload || typeof payload !== "object") throw new Error("Invalid SSE payload");
          yield { event, data: payload };
        }
        event = "message";
        data = "";
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data += line.slice(5) + "\n";
      }
    }
  }
}
