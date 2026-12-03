CREATE TABLE memory_hook_version (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain text NOT NULL,
  domain_id text NOT NULL,
  hook_id text NOT NULL,
  effective_chapter integer NOT NULL,
  state jsonb,
  UNIQUE (domain, domain_id, hook_id, effective_chapter)
);

-- A legacy row establishes its most recently dated state only. Earlier notes
-- or the chapter at which a resolved hook was still open cannot be inferred.
INSERT INTO memory_hook_version (domain, domain_id, hook_id, effective_chapter, state)
SELECT domain, domain_id, hook_id, greatest(start_chapter, last_advanced_chapter),
       jsonb_build_object('startChapter', start_chapter, 'type', type,
         'status', status, 'expectedPayoff', expected_payoff, 'notes', notes)
FROM memory_hook;
