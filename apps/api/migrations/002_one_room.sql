-- One room per call: the operator joins the customer's room and track permissions separate them.
ALTER TABLE calls DROP COLUMN room_b;
ALTER TABLE calls RENAME COLUMN room_a TO room;
