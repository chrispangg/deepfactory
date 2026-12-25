-- The model an agent said it used

ALTER TABLE runs ADD COLUMN IF NOT EXISTS reported_model TEXT;
