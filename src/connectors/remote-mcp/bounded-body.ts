const UNPARSED_BYTES = 65_536;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface BodyBound {
  limit: number;
  /** The JSON-RPC request an event stream answers, when known. */
  rpcId: string | number | undefined;
  exceeded: () => Error;
  /** Each SSE event id the stream carries, for a resumption to find its call. */
  onEventId?: ((id: string) => void) | undefined;
  /**
   * True bounds every 2xx body whole, 202 included, whatever its Content-Type,
   * for a reader that parses the whole answer (an OAuth step's): neither its
   * status nor an event-stream type can turn the bound into a prefix.
   */
  whole?: boolean;
}

/**
 * Bound one MCP transport response, whatever its status.
 *
 * An HTTP error or 202 keeps its status, so authentication recovery and write
 * outcomes are unchanged, and its body ends after its first 64 KiB. A JSON
 * body past `limit`, declared or counted, fails with `exceeded()`. An event
 * stream passes events on as they arrive and bounds each one to `limit`; past
 * it, the source is cancelled and, when `rpcId` is known, the stream ends with
 * a JSON-RPC error answering it, because the SDK settles a request only from
 * an answer, never from a broken body. With `whole`, every 2xx body is
 * bounded whole, as JSON is, and only a non-2xx body ends as a prefix.
 */
export function boundedMcpBody(response: Response, bound: BodyBound): Response {
  const source = response.body;
  if (!source) return response;
  const parsed = response.ok && (bound.whole === true || (response.status !== 202 && response.status !== 204));
  const sse =
    parsed &&
    bound.whole !== true &&
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
  if (parsed && !sse && Number(response.headers.get("content-length")) > bound.limit) {
    void source.cancel().catch(() => {});
    throw bound.exceeded();
  }
  const reader = source.getReader();
  const release = () => {
    try {
      reader.releaseLock();
    } catch {}
  };
  const stop = () => reader.cancel().then(release, release);
  let bytesInBodyOrEvent = 0;
  let lineStart = true;
  let afterCr = false;
  let eventIdCandidate: number[] | undefined = [];
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        release();
        throw error;
      });
      if (done) {
        release();
        return controller.close();
      }
      if (!parsed) {
        const keep = UNPARSED_BYTES - bytesInBodyOrEvent;
        bytesInBodyOrEvent += value.byteLength;
        if (value.byteLength <= keep) return controller.enqueue(value);
        controller.enqueue(value.subarray(0, keep));
        controller.close();
        return void (await stop());
      }
      if (!sse) {
        bytesInBodyOrEvent += value.byteLength;
        if (bytesInBodyOrEvent <= bound.limit) return controller.enqueue(value);
        await stop();
        return controller.error(bound.exceeded());
      }
      for (let index = 0; index < value.length; index++) {
        const byte = value[index]!;
        if (afterCr && byte === 10) {
          afterCr = false;
          continue;
        }
        afterCr = byte === 13;
        if (byte !== 10 && byte !== 13) {
          lineStart = false;
          if (eventIdCandidate)
            eventIdCandidate =
              eventIdCandidate.length < 512 ? (eventIdCandidate.push(byte), eventIdCandidate) : undefined;
          if (++bytesInBodyOrEvent > bound.limit) {
            await stop();
            const error = bound.exceeded();
            const answer =
              bound.rpcId === undefined
                ? ""
                : `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: bound.rpcId, error: { code: -32603, message: error.message } })}\n\n`;
            controller.enqueue(value.subarray(0, index));
            controller.enqueue(encoder.encode(`\n\n${answer}`));
            return controller.close();
          }
          continue;
        }
        if (eventIdCandidate?.[0] === 105 && eventIdCandidate[1] === 100 && eventIdCandidate[2] === 58)
          bound.onEventId?.(decoder.decode(new Uint8Array(eventIdCandidate.slice(eventIdCandidate[3] === 32 ? 4 : 3))));
        eventIdCandidate = [];
        if (lineStart) bytesInBodyOrEvent = 0;
        lineStart = true;
      }
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason).then(release, release),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
