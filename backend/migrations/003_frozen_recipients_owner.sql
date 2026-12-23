-- Recipient ids now resolve inside the uploading tenant (see settleChunk), so the demo's frozen
-- recipients must be owned by the tenant whose CSVs reference them, or they'd never be matched.
UPDATE accounts SET tenant_id = 'acme', updated_at = now() WHERE id LIKE 'acct_r_frozen_%' AND tenant_id IS NULL;
