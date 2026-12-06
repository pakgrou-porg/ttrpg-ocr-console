BEGIN;

INSERT INTO llm_providers (
  name, display_name, provider_type, base_url, port, model_id,
  context_length, max_tokens, default_temperature, api_prefix,
  supports_chat, supports_vision, supports_embedding, supports_reasoning,
  is_default, is_active, notes, available_models
) VALUES
  ('kodex-layout-lora',
   'Kodex Layout LoRA (Gemma-4 E4B) [Stage 1]',
   'local_stage_adapter', 'http://10.116.2.155', 8765, 'kodex-layout-lora',
   4096, 512, 0.05, '/v1',
   true, true, false, false, false, true,
   'Custom-tuned Stage 1 (layout_analysis) QLoRA on unsloth/gemma-4-E4B-it. val 0.7389 / test 0.7908 (beats 31B teacher 0.7273). Runs via the on-demand Stage Lifecycle GPU worker (stage_lifecycle_runner.py) from /app/workspace/models/loras/kodex-layout-lora - NOT a standalone HTTP server; requires the worker daemon (KODEX_STAGE_LIFECYCLE_URL).',
   '["kodex-layout-lora"]'::jsonb),

  ('kodex-vision-bbox-detector',
   'Kodex Vision BBox Detector (RT-DETR-v2) [Stage 2]',
   'local_stage_adapter', 'http://10.116.2.155', 8765, 'kodex-vision-bbox-detector',
   4096, 2048, 0.05, '/v1',
   true, true, false, false, false, true,
   'Custom-trained Stage 2 (bbox_detection) PekingU/rtdetr_v2_r50vd 640x640 2D detector + RFS model soup. val 0.8287 / test 0.8082 vs 31B VLM 0.1725 (+380%), 14.2ms/page, only 171.7MB. Runs via the on-demand Stage Lifecycle GPU worker - NOT a standalone HTTP server.',
   '["kodex-vision-bbox-detector"]'::jsonb),

  ('kodex-tabular-lora',
   'Kodex Tabular LoRA (Qwen3.5-4B) [Stage 3]',
   'local_stage_adapter', 'http://10.116.2.155', 8765, 'kodex-tabular-lora',
   4096, 1536, 0.05, '/v1',
   true, true, false, false, false, true,
   'Custom-tuned Stage 3 (tabular_extraction) QLoRA on unsloth/Qwen3.5-4B, bbox-cropped tables/stat_blocks (461 crops). val 0.7684 / test 0.8047 vs 31B 0.5251 (+46%). Shares the Qwen3.5-4B base with kodex-ocr-lora and kodex-breaks-lora (hot-swappable). Requires the Stage Lifecycle GPU worker.',
   '["kodex-tabular-lora"]'::jsonb),

  ('kodex-ocr-lora',
   'Kodex OCR LoRA (Qwen3.5-4B) [Stage 4]',
   'local_stage_adapter', 'http://10.116.2.155', 8765, 'kodex-ocr-lora',
   4096, 1536, 0.0, '/v1',
   true, true, false, false, false, true,
   'Custom-tuned Stage 4 (ocr_extraction) QLoRA on unsloth/Qwen3.5-4B, bbox-cropped prose regions (728 crops), vision layers frozen. 99.7% TTRPG abbreviation fidelity. Hot-swaps onto the same Qwen3.5-4B base as kodex-tabular-lora. Requires the Stage Lifecycle GPU worker.',
   '["kodex-ocr-lora"]'::jsonb),

  ('kodex-breaks-lora',
   'Kodex Breaks LoRA (Qwen3.5-4B + TOC) [Stage 5]',
   'local_stage_adapter', 'http://10.116.2.155', 8765, 'kodex-breaks-lora',
   4096, 768, 0.05, '/v1',
   true, false, false, true, false, true,
   'Custom-tuned Stage 5 (content_break_detect) QLoRA on unsloth/Qwen3.5-4B, grounded with the 15-page Front-Matter TOC + Document Heading Skeleton. val 0.5988 / test 0.6256 vs 4B base 0.4834. Hot-swaps onto the shared Qwen3.5-4B base. Requires the Stage Lifecycle GPU worker.',
   '["kodex-breaks-lora"]'::jsonb)

ON CONFLICT (name) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  provider_type = EXCLUDED.provider_type,
  base_url = EXCLUDED.base_url,
  port = EXCLUDED.port,
  model_id = EXCLUDED.model_id,
  context_length = EXCLUDED.context_length,
  max_tokens = EXCLUDED.max_tokens,
  default_temperature = EXCLUDED.default_temperature,
  supports_chat = EXCLUDED.supports_chat,
  supports_vision = EXCLUDED.supports_vision,
  supports_reasoning = EXCLUDED.supports_reasoning,
  is_active = true,
  notes = EXCLUDED.notes,
  available_models = EXCLUDED.available_models;

COMMIT;

SELECT id, name, display_name, provider_type, base_url, port, model_id, is_active, supports_vision
FROM llm_providers ORDER BY id;
