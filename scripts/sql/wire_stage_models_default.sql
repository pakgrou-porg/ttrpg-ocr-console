-- =============================================================================
-- Wire the 5 promoted custom stage models into execution as the DEFAULT path,
-- with Asus Gemma-4 31B / Halo QFN Vision retained as override + fallback.
--
-- provider_type is set to openai_compatible (NOT local_stage_adapter) because
-- drizzle/schema.ts PROVIDER_TYPES does not include local_stage_adapter, so the
-- zod validation in providers.create/update would reject any later UI edit.
-- openai_compatible routes through the identical invoke path:
--   base_url + port + api_prefix + /chat/completions
--   -> http://10.116.2.155:8765/v1/chat/completions  (stage lifecycle facade)
-- =============================================================================

BEGIN;

-- 1. Make the five adapters a valid, UI-editable provider type.
UPDATE llm_providers
SET provider_type = 'openai_compatible',
    api_prefix = '/v1',
    notes = notes || ' [Wired as default primary; routed via the Stage Lifecycle GPU worker OpenAI-compatible facade on MSI :8765.]'
WHERE name IN (
  'kodex-layout-lora',
  'kodex-vision-bbox-detector',
  'kodex-tabular-lora',
  'kodex-ocr-lora',
  'kodex-breaks-lora'
);

-- 2. Default the five core pipeline stages to the custom adapters,
--    keeping Asus (2) and Halo (7) as secondary + fallback so a different
--    endpoint can be invoked instead by editing the inscription in Assignments.
UPDATE stage_inscriptions SET
  primary_provider_id   = 9,   -- kodex-layout-lora
  secondary_provider_id = 2,   -- Asus Gemma-4 31B Vision
  fallback_provider_id  = 7    -- Halo Qwen 3.8 Flash Next Vision
WHERE stage = 'layout_analysis';

UPDATE stage_inscriptions SET
  primary_provider_id   = 10,  -- kodex-vision-bbox-detector
  secondary_provider_id = 2,
  fallback_provider_id  = 7
WHERE stage = 'bbox_detection';

UPDATE stage_inscriptions SET
  primary_provider_id   = 11,  -- kodex-tabular-lora
  secondary_provider_id = 2,
  fallback_provider_id  = 7
WHERE stage = 'tabular_extraction';

UPDATE stage_inscriptions SET
  primary_provider_id   = 12,  -- kodex-ocr-lora
  secondary_provider_id = 2,
  fallback_provider_id  = 7
WHERE stage = 'ocr_extraction';

UPDATE stage_inscriptions SET
  primary_provider_id   = 13,  -- kodex-breaks-lora
  secondary_provider_id = 7,
  fallback_provider_id  = 2
WHERE stage = 'content_break_detect';

COMMIT;

\echo '=== providers (all active, all UI-editable types) ==='
SELECT id, display_name, provider_type, base_url, port, model_id
FROM llm_providers WHERE is_active = true ORDER BY id;

\echo '=== assignments: custom adapters are now the default primary ==='
SELECT si.stage,
       p1.display_name AS primary_provider,
       p2.display_name AS secondary_override,
       p3.display_name AS fallback
FROM stage_inscriptions si
LEFT JOIN llm_providers p1 ON p1.id = si.primary_provider_id
LEFT JOIN llm_providers p2 ON p2.id = si.secondary_provider_id
LEFT JOIN llm_providers p3 ON p3.id = si.fallback_provider_id
ORDER BY si.id;
