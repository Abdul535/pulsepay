-- Demo seed data. Every starting balance is minted via a 'genesis' ledger entry, so
-- the expected Total System Balance = SUM(genesis) and must never change afterwards.

INSERT INTO accounts (id, tenant_id, kind) VALUES ('platform_fee_escrow', NULL, 'escrow');

INSERT INTO tenants (id, name, api_key, webhook_url, webhook_secret, main_account_id) VALUES
  ('acme',    'Acme Corp',   'pk_acme_demo',    'http://mock-receiver:4000/mock-webhook/acme',    'whsec_acme_demo',    'acct_acme_main'),
  ('globex',  'Globex Inc',  'pk_globex_demo',  'http://mock-receiver:4000/mock-webhook/globex',  'whsec_globex_demo',  'acct_globex_main'),
  ('initech', 'Initech LLC', 'pk_initech_demo', 'http://mock-receiver:4000/mock-webhook/initech', 'whsec_initech_demo', 'acct_initech_main');

INSERT INTO accounts (id, tenant_id, balance_cents, frozen) VALUES
  ('acct_acme_main',    'acme',    100000000000, false),
  ('acct_globex_main',  'globex',   10000000000, false),
  ('acct_initech_main', 'initech',  10000000000, false),
  ('acct_alice',        'acme',        1000000, false),
  ('acct_bob',          'acme',        1000000, false),
  ('acct_globex_ops',   'globex',      5000000, false),
  ('acct_r_frozen_1',   NULL,                0, true),
  ('acct_r_frozen_2',   NULL,                0, true),
  ('acct_r_frozen_3',   NULL,                0, true);

INSERT INTO ledger_entries (txn_type, txn_ref, account_id, amount_cents)
SELECT 'genesis', 'seed', id, balance_cents FROM accounts WHERE balance_cents > 0;
