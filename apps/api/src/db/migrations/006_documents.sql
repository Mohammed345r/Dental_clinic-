-- Printed documents (FR-RX-06, FR-RX-08): a fingerprint of what was signed, checked by the public verify page.
ALTER TABLE prescriptions ADD COLUMN doc_hash text;
ALTER TABLE consents ADD COLUMN doc_hash text;
ALTER TABLE branches ADD COLUMN address text;
ALTER TABLE branches ADD COLUMN phone text;
