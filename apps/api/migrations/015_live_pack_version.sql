-- enabled_version becomes the live version: the one new calls get, moved only to a version whose eval
-- passed (packs.ts, promote). Until now a publish went to calls at once and enabled_version was never
-- read; an enabled pack's calls were on its active version. Keep them there: what takes calls today
-- keeps taking them, and from here on a new version waits for its eval.
UPDATE packs SET enabled_version = active_version WHERE enabled_at IS NOT NULL;
