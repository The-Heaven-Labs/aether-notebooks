-- #326: per-agent default reasoning effort. A per-chat selection still wins.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;
