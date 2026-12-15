-- Encrypted folders: set when a locked folder has been turned into a vault
-- (its files encrypted on the NAS). The id is not secret; it binds the
-- vault's key header and index to this folder.
ALTER TABLE folder_locks ADD COLUMN vault_id TEXT;
