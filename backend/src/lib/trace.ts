import crypto from 'node:crypto';

/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/) without an OpenTelemetry SDK.
 *
 * One trace id follows a payout batch across process boundaries:
 *   client traceparent (or a fresh id) -> API request logs -> payout_batches.trace_id
 *   -> worker logs for that batch -> traceparent header on every webhook it causes.
 * So `trace_id=<id>` finds every log line, in every container, for one upload. The ids use the
 * OTel format, so swapping in the real SDK + a collector later keeps the same ids end to end.
 */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

export const newTraceId = () => crypto.randomBytes(16).toString('hex');
const newSpanId = () => crypto.randomBytes(8).toString('hex');

/** The trace id from an incoming `traceparent` header, or null if it's missing or malformed. */
export function traceIdFrom(header: string | string[] | undefined): string | null {
  const m = typeof header === 'string' ? TRACEPARENT.exec(header.trim()) : null;
  // All-zero ids are invalid per the spec.
  return m && !/^0+$/.test(m[1]) ? m[1] : null;
}

/** A `traceparent` header that continues `traceId` with a new span (sampled flag set). */
export const traceparent = (traceId: string) => `00-${traceId}-${newSpanId()}-01`;
