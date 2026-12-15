-- Wrong-key unlock attempts per passkey (TD-033): 5 in a row delete it.
ALTER TABLE passkeys ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
