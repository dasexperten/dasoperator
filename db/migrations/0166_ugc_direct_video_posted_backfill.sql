-- Owner 2026-11-29 (gorbuntsova_psy): creators whose finished video with our product was verified
-- from Direct stayed at paid / ordered / creation, because that path never moved the stage.
-- Same guard as ugc-content-review: only pre-posted stages, never over a manual stage.
UPDATE ugc_creators SET lifecycle_stage='posted', updated_at=CAST(strftime('%s','now') AS INTEGER)*1000
WHERE archived_at IS NULL
  AND COALESCE(lifecycle_stage,'') IN ('','replied','agreed','cart','paid','ordered','creation','silent')
  AND EXISTS (SELECT 1 FROM ugc_content c WHERE c.creator_id=ugc_creators.id AND c.id LIKE 'ugcc_dv_%' AND c.product_status='identified' AND c.link_status='active')
  AND NOT EXISTS (SELECT 1 FROM crm_sync_state WHERE key='manual_stage:'||ugc_creators.id AND json_valid(value) AND json_type(value,'$.to')='text' AND json_type(value,'$.at') IN ('integer','real'));
