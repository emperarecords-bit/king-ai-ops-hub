import { KINEMA_INVENTORY_MAX_REPORT_BYTES } from './inventory-reporting';
import type { KinemaHostReceiver } from './host-receiver';

export const KINEMA_HOST_ROUTE_MAX_BODY_BYTES = KINEMA_INVENTORY_MAX_REPORT_BYTES;

export function createKinemaHostPostHandler(receiver: KinemaHostReceiver): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (!isJsonContentType(request.headers.get('content-type'))) {
      return errorResponse(415, 'content_type_required');
    }
    const body = await readBoundedBody(request, KINEMA_HOST_ROUTE_MAX_BODY_BYTES);
    if (body === null) return errorResponse(413, 'payload_oversized');
    const result = await receiver.receive({
      authorization: request.headers.get('authorization'),
      body,
    });
    return new Response(Buffer.from(result.body).toString('utf8'), { status: result.status, headers: result.headers });
  };
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const normalized = value.toLowerCase().replace(/\s+/g, ' ').trim();
  return normalized === 'application/json' || normalized === 'application/json; charset=utf-8';
}

async function readBoundedBody(request: Request, maximumBytes: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximumBytes)) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximumBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}
