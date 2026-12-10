-- In-person sessions (docs/in-person.md): one tablet between two people in a room, no phone leg. A
-- third direction, so history, billing and the reconciler can tell a session from a call.
ALTER TABLE calls DROP CONSTRAINT calls_direction_check;
ALTER TABLE calls ADD CONSTRAINT calls_direction_check CHECK (direction IN ('inbound', 'outbound', 'in_person'));
