-- Which message's turn started again after the server stopped, so that it does so only once

ALTER TABLE runs ADD COLUMN IF NOT EXISTS restarted_message_id TEXT;
