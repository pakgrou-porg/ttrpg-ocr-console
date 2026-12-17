#!/usr/bin/env python3
"""CPU-only checks for model selection and the pre-training validation gate."""
import contextlib
import io
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import train_stage_lora as trainer


class StopBeforeModelLoad(Exception):
    pass


class TestModelSelection(unittest.TestCase):
    def test_explicit_qwen_model_is_sent_to_each_stage_loader(self):
        for stage, cfg in trainer.STAGE_CONFIGS.items():
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as tmp:
                events = []
                class Vision:
                    @staticmethod
                    def from_pretrained(name, **kwargs):
                        events.append(("vision", name, kwargs))
                        raise StopBeforeModelLoad
                class Language:
                    @staticmethod
                    def from_pretrained(name, **kwargs):
                        events.append(("language", name, kwargs))
                        raise StopBeforeModelLoad
                unsloth = types.ModuleType("unsloth")
                unsloth.FastVisionModel, unsloth.FastLanguageModel = Vision, Language
                trl = types.ModuleType("trl")
                trl.SFTConfig, trl.SFTTrainer = object, object
                datasets = types.ModuleType("datasets")
                datasets.Dataset = object
                args = trainer.build_arg_parser().parse_args([
                    "--stage", stage, "--train-jsonl", "unused.jsonl", "--output-dir", tmp,
                    "--base-model", "unsloth/Qwen3.5-4B"])
                with mock.patch.dict(sys.modules, {"unsloth": unsloth, "trl": trl, "datasets": datasets}), \
                     mock.patch.object(trainer, "_require_training_stack"), \
                     contextlib.redirect_stdout(io.StringIO()):
                    with self.assertRaises(StopBeforeModelLoad):
                        trainer.train(args)
                self.assertEqual(len(events), 1)
                self.assertEqual(events[0][0], "vision" if cfg.requires_images else "language")
                self.assertEqual(events[0][1], "unsloth/Qwen3.5-4B")
                self.assertEqual(events[0][2]["max_seq_length"], cfg.max_seq_length)

    def test_legacy_default_and_explicit_override_are_preserved(self):
        for stage, cfg in trainer.STAGE_CONFIGS.items():
            with self.subTest(stage=stage), contextlib.redirect_stdout(io.StringIO()):
                args = trainer.build_arg_parser().parse_args(["--stage", stage, "--train-jsonl", "unused"])
                self.assertEqual(trainer.print_stage_config(cfg, args)["base_model"], cfg.default_base_model)
                args.base_model = "other/example"
                self.assertEqual(trainer.print_stage_config(cfg, args)["base_model"], "other/example")


class TestPretrainGate(unittest.TestCase):
    def run_main(self, bad_paths=(), extra=()):
        paths = []
        def validate(path, stage):
            paths.append((path, stage))
            return types.SimpleNamespace(errors=["invalid"] if path in bad_paths else [])
        argv = ["--stage", "ocr_extraction", "--train-jsonl", "train.jsonl",
                "--val-jsonl", "val.jsonl", "--base-model", "unsloth/Qwen3.5-4B",
                "--output-dir", "unused"] + list(extra)
        with mock.patch.object(trainer, "validate_jsonl", side_effect=validate), \
             mock.patch.object(trainer, "_print_dataset_report"), \
             mock.patch.object(trainer, "train", return_value=42) as run, \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            result = trainer.main(argv)
        return result, paths, run.called

    def test_invalid_validation_split_blocks_training(self):
        result, paths, called = self.run_main(bad_paths={"val.jsonl"})
        self.assertEqual(result, 1)
        self.assertEqual(paths, [("train.jsonl", "ocr_extraction"), ("val.jsonl", "ocr_extraction")])
        self.assertFalse(called)

    def test_valid_splits_pass_gate(self):
        result, paths, called = self.run_main()
        self.assertEqual(result, 42)
        self.assertEqual([p for p, _ in paths], ["train.jsonl", "val.jsonl"])
        self.assertTrue(called)

    def test_invalid_train_split_blocks_training(self):
        result, paths, called = self.run_main(bad_paths={"train.jsonl"})
        self.assertEqual(result, 1)
        self.assertEqual(paths[0][0], "train.jsonl")
        self.assertFalse(called)

    def test_explicit_skip_still_skips_validation(self):
        result, paths, called = self.run_main(bad_paths={"val.jsonl"}, extra=["--skip-validation"])
        self.assertEqual(result, 42)
        self.assertEqual(paths, [])
        self.assertTrue(called)

    def test_dry_run_validates_both_and_never_trains(self):
        result, paths, called = self.run_main(bad_paths={"val.jsonl"}, extra=["--dry-run"])
        self.assertEqual(result, 1)
        self.assertEqual([p for p, _ in paths], ["train.jsonl", "val.jsonl"])
        self.assertFalse(called)


if __name__ == "__main__":
    unittest.main()
