-- Trace id of the request that uploaded the batch (W3C trace-context format, see src/lib/trace.ts).
-- The worker logs it and the dispatcher forwards it as `traceparent`, so one id links the API,
-- worker and webhook logs for a batch. Nullable: batches created before this migration have none.
ALTER TABLE payout_batches ADD COLUMN trace_id TEXT;
