ALTER TABLE tables ADD COLUMN turn_user_id INTEGER;
ALTER TABLE tables ADD COLUMN turns INTEGER NOT NULL DEFAULT 1;
UPDATE tables SET turn_user_id = host_id WHERE turn_user_id IS NULL;
