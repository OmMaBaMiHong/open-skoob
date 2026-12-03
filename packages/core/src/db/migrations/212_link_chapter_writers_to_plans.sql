-- Persist each chapter's planning step once. Leave the original event payloads,
-- chapter content, review state, attempts and model accounting intact.
DO $$
DECLARE
  wf record;
  imported jsonb;
  material jsonb;
  sources jsonb;
  first_writer text;
  insertion_ordinal int;
  links jsonb;
  payload jsonb;
  seq int;
BEGIN
  FOR wf IN
    SELECT s.workflow_id FROM workflow_streams s WHERE EXISTS (
      SELECT 1 FROM workflow_steps w WHERE w.workflow_id=s.workflow_id
      AND w.type='chapter_write' AND nullif(w.input_json::jsonb->>'chapterPlanStepId','') IS NULL
    ) ORDER BY s.workflow_id FOR UPDATE OF s
  LOOP
    imported := NULL;
    -- Adopted manuscripts may predate the first planning step. Materialize their
    -- existing chapter memos/titles as the same plan used by a newly adopted book.
    WITH adopted AS (
      SELECT w.step_id,w.ordinal,w.input_json::jsonb AS i,split_part(w.step_id,'-',2)::int AS n
      FROM workflow_steps w WHERE w.workflow_id=wf.workflow_id AND w.type='chapter_write'
        AND w.input_json::jsonb ? 'restoredStep'
        AND NOT EXISTS (SELECT 1 FROM workflow_steps p WHERE p.workflow_id=w.workflow_id AND p.type='chapter_plan'
          AND p.step_id ~ '^chapter_plan-[0-9]+$' AND split_part(p.step_id,'-',2)::int <= split_part(w.step_id,'-',2)::int)
    )
    SELECT jsonb_agg(coalesce(i#>'{restoredStep,output,priorChapterPlan}',
                   jsonb_build_object('chapter_num',n,'title',i#>>'{restoredStep,output,title}')) ORDER BY n),
           jsonb_agg(i#>'{restoredStep,sourceFiles,0}' ORDER BY n) FILTER (WHERE i#>'{restoredStep,sourceFiles,0}' IS NOT NULL),
           (array_agg(step_id ORDER BY ordinal))[1], min(ordinal)
      INTO material,sources,first_writer,insertion_ordinal FROM adopted;
    IF material IS NOT NULL THEN
      material := jsonb_build_object('chapters',material,'active_chapter',material->0);
      SELECT jsonb_build_object('id','adopted-chapter-outlines','type','chapter_plan','version',1,'requiresReview',false,
        'input',((input_json::jsonb-'restoredStep') || jsonb_build_object('chapterNumber',1,
          'restoredStep',jsonb_build_object('id','adopted-chapter-outlines','output',material,'sourceFiles',coalesce(sources,'[]'::jsonb)))))
        INTO imported FROM workflow_steps WHERE workflow_id=wf.workflow_id AND step_id=first_writer;
      UPDATE workflow_steps SET ordinal=ordinal+1 WHERE workflow_id=wf.workflow_id AND ordinal>=insertion_ordinal;
      INSERT INTO workflow_steps(workflow_id,ordinal,step_id,type,input_json,status,output_json)
        VALUES(wf.workflow_id,insertion_ordinal,'adopted-chapter-outlines','chapter_plan',(imported->'input')::text,'confirmed',material);
    END IF;
    -- The plan's start number was the persisted cycle boundary of these jobs.
    -- A planning step can still be pending when its writer has already been queued.
    SELECT jsonb_object_agg(w.step_id, coalesce(p.step_id, CASE WHEN w.input_json::jsonb ? 'restoredStep' THEN imported->>'id' END)) INTO links
      FROM workflow_steps w LEFT JOIN LATERAL (
        SELECT step_id FROM workflow_steps WHERE workflow_id=w.workflow_id AND type='chapter_plan'
          AND step_id ~ '^chapter_plan-[0-9]+$' AND split_part(step_id,'-',2)::int<=split_part(w.step_id,'-',2)::int
        ORDER BY split_part(step_id,'-',2)::int DESC LIMIT 1
      ) p ON true WHERE w.workflow_id=wf.workflow_id AND w.type='chapter_write'
        AND nullif(w.input_json::jsonb->>'chapterPlanStepId','') IS NULL;
    UPDATE workflow_steps w SET input_json=jsonb_set(w.input_json::jsonb,'{chapterPlanStepId}',to_jsonb(k.value))::text
      FROM jsonb_each_text(links) k WHERE k.value IS NOT NULL AND w.workflow_id=wf.workflow_id AND w.step_id=k.key;
    IF EXISTS (SELECT 1 FROM workflow_steps WHERE workflow_id=wf.workflow_id AND type='chapter_write'
        AND nullif(input_json::jsonb->>'chapterPlanStepId','') IS NULL) THEN
      RAISE EXCEPTION 'Missing source planning step in workflow %',wf.workflow_id;
    END IF;
    payload := jsonb_build_object('links',links);
    IF imported IS NOT NULL THEN
      payload := payload || jsonb_build_object('importedPlan',imported,'beforeStepId',first_writer);
    END IF;
    UPDATE workflow_streams SET projection_version=CASE WHEN projection_version=version THEN version+1 ELSE projection_version END,
      version=version+1 WHERE workflow_id=wf.workflow_id RETURNING version INTO seq;
    INSERT INTO workflow_events(event_id,workflow_id,sequence,type,occurred_at,data_json)
      VALUES(gen_random_uuid()::text,wf.workflow_id,seq,'workflow.chapter-plans-linked',
        to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),payload::text);
  END LOOP;
END $$;
