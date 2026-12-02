# Evos' Infinite Kodex — Stage Model Tuning & Evaluation Leaderboard

*Last updated: 2026-12-02 23:34:19 UTC*

| Timestamp (UTC) | Experiment ID | Stage | Role / Phase | Base Model / Endpoint | Split | Samples | Composite Score | Key Sub-Metrics | Avg Latency | Peak VRAM | Promoted |
|---|---|---|---|---|---|---:|---:|---|---:|---:|---|
| 20261202T165300Z | `layout_analysis_asus_gemma4_31b_baseline` | `layout_analysis` | **baseline_endpoint** | `google/gemma-4-31B-it-qat-w4a16-ct @ Asus (.56:11434)` | `val` | 25 | **0.9504** | `layout_type_accuracy=1.000`, `column_exact_match=1.000`, `element_flag_macro_f1=0.835`, `per_flag_f1={'has_table': 0.888889, 'has_stat_block': None, 'has_sidebar': None, 'has_advertisement': None, 'has_image_or_art': 0.909091, 'has_list': 0.705882}` | 5776 ms | 0 MB | — |
| 20261202T223404Z | `layout_analysis_msi_gemma4_e4b_karpathy` | `layout_analysis` | **baseline_zero_shot** | `unsloth/gemma-4-E4B-it` | `val` | 35 | **0.5168** | `layout_type_accuracy=0.971`, `column_exact_match=0.086`, `element_flag_macro_f1=0.194`, `per_flag_f1={'has_table': 0.25, 'has_stat_block': None, 'has_sidebar': 0.0, 'has_advertisement': 0.0, 'has_image_or_art': 0.32, 'has_list': 0.4}` | 7228 ms | 11002 MB | — |
| 20261202T173800Z | `layout_analysis_msi_gemma4_e4b_baseline` | `layout_analysis` | **baseline_zero_shot** | `unsloth/gemma-4-E4B-it (MSI RTX 5080)` | `val` | 35 | **0.5169** | `layout_type_accuracy=0.971`, `column_exact_match=0.086`, `element_flag_macro_f1=0.194` | 7227 ms | 5412 MB | — |
| 20261202T183200Z | `layout_analysis_msi_gemma4_e4b_karpathy_round_1` | `layout_analysis` | **tuned_qlora_round_1** | `unsloth/gemma-4-E4B-it + kodex-layout-lora (r=16)` | `val` | 20 | **0.7365** | `layout_type_accuracy=0.950`, `column_exact_match=0.900`, `element_flag_macro_f1=0.280`, `per_flag_f1={'has_table': 0.9, 'has_stat_block': None, 'has_sidebar': 0.0, 'has_advertisement': 0.0, 'has_image_or_art': 0.5, 'has_list': 0.0}` | 17122 ms | 11188 MB | ✅ YES |
