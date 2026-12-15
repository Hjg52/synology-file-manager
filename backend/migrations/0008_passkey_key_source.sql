-- Where the passkey secret's key comes from (TD-033): 'prf' = the passkey's
-- PRF output; 'device' = a non-extractable key kept in that browser, for
-- passkey providers without PRF (e.g. Bitwarden on iOS).
ALTER TABLE passkeys ADD COLUMN key_source TEXT NOT NULL DEFAULT 'prf';
