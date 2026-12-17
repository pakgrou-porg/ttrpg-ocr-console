#!/usr/bin/env python3
"""Focused, model-free regression tests for the vision trainer."""
import copy
import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import train_stage_lora as trainer


def sample():
    return {"messages": [
        {"role": "system", "content": "system"},
        {"role": "user", "content": [
            {"type": "text", "text": "read"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
            {"type": "image", "image": "relative/page.png"},
        ]},
        {"role": "assistant", "content": '{"content_blocks": []}'},
    ], "metadata": {"stage": "ocr_extraction"}}


class TestPrepareVision(unittest.TestCase):
    def test_both_exporter_formats_order_and_no_mutation(self):
        original = sample()
        before = copy.deepcopy(original)
        out = trainer._prepare_unsloth_vision(original)
        self.assertEqual(original, before)
        self.assertEqual(out["metadata"], before["metadata"])
        self.assertEqual(out["images"], ["data:image/png;base64,AAAA", "relative/page.png"])
        self.assertEqual(out["messages"][0]["content"], [{"type": "text", "text": "system"}])
        self.assertEqual(out["messages"][1]["content"], [
            {"type": "text", "text": "read"}, {"type": "image"}, {"type": "image"}])
        self.assertEqual(out["messages"][2]["content"],
                         [{"type": "text", "text": '{"content_blocks": []}'}])
        self.assertEqual(trainer._prepare_unsloth_vision(out), out)

    def test_existing_column_and_inline_images_preserve_marker_order(self):
        record = {"messages": [{"role": "user", "content": [
            {"type": "image"}, {"type": "image_url", "image_url": {"url": "https://example.test/x.png"}},
            {"type": "image"}]}], "images": ["a.png", "b.png"]}
        out = trainer._prepare_unsloth_vision(record)
        self.assertEqual(out["images"], ["a.png", "https://example.test/x.png", "b.png"])
        self.assertEqual(len(out["messages"][0]["content"]), 3)

    def test_rejects_missing_ambiguous_or_invalid_images(self):
        invalid = [
            {"messages": [{"role": "user", "content": [{"type": "image"}]}]},
            {"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {}}]}]},
            {"messages": [{"role": "user", "content": [{"type": "image", "image": ""}]}]},
            {"messages": [{"role": "user", "content": "no image"}]},
            {"messages": [{"role": "user", "content": [{"type": "image", "image": "a"}]}], "images": ["unused"]},
            {"messages": [{"role": "user", "content": [{"type": "video", "video": "v"}]}]},
            {"messages": [{"role": "user", "content": None}]},
        ]
        for record in invalid:
            with self.subTest(record=record), self.assertRaises(ValueError):
                trainer._prepare_unsloth_vision(record)


class TestVisionValidation(unittest.TestCase):
    def test_validates_column_backed_and_inline_data_url_records(self):
        import base64
        img = "data:image/png;base64," + base64.b64encode(
            b"\x89PNG\r\n\x1a\n" + b"0123456789abcdef").decode()
        rows = []
        for content, images in [
            ([{"type": "image"}, {"type": "text", "text": "read"}], [img]),
            ([{"type": "image_url", "image_url": {"url": img}}], None),
        ]:
            row = {"messages": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": content},
                {"role": "assistant", "content": '{"content_blocks": []}'},
            ], "metadata": {"stage": "ocr_extraction"}}
            if images is not None: row["images"] = images
            rows.append(row)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "records.jsonl")
            with open(path, "w", encoding="utf-8") as f:
                for row in rows: f.write(json.dumps(row) + "\n")
            report = trainer.validate_jsonl(path, "ocr_extraction")
            self.assertEqual(report.errors, [])
            self.assertEqual(report.valid_records, 2)
            self.assertEqual(report.images_checked, 2)
            self.assertEqual(trainer.load_train_records(path, "ocr_extraction")[0]["images"], [img])


class StopBeforeTraining(Exception):
    pass


class TestTrainerWiring(unittest.TestCase):
    def test_vision_wires_response_mask_and_normalized_records_for_both_splits(self):
        events = {}
        class Vision:
            @staticmethod
            def from_pretrained(name, **kwargs):
                events["load"] = (name, kwargs)
                return object(), object()
            @staticmethod
            def for_training(model):
                events["for_training"] = True
            @staticmethod
            def get_peft_model(model, **kwargs):
                events["peft"] = kwargs
                return model
        class Config:
            def __init__(self, **kwargs): self.kwargs = kwargs
        class Collator:
            def __init__(self, model, processor, **kwargs): events["collator"] = kwargs
        class SFT:
            def __init__(self, **kwargs): events["sft"] = kwargs
            def train(self): raise StopBeforeTraining()
        class Dataset:
            @staticmethod
            def from_list(rows):
                return ("dataset", rows)
        unsloth = types.ModuleType("unsloth")
        unsloth.FastVisionModel = Vision
        unsloth.FastLanguageModel = Vision
        unsloth.UnslothVisionDataCollator = Collator
        sub = types.ModuleType("unsloth.trainer"); sub.UnslothVisionDataCollator = Collator
        trl = types.ModuleType("trl"); trl.SFTConfig = Config; trl.SFTTrainer = SFT
        legacy = types.ModuleType("unsloth.trainers"); legacy.SFTConfig = Config; legacy.SFTTrainer = SFT
        datasets = types.ModuleType("datasets"); datasets.Dataset = Dataset
        torch = types.ModuleType("torch"); torch.float16 = object(); torch.cuda = types.SimpleNamespace(is_available=lambda: False)
        modules = {"unsloth": unsloth, "unsloth.trainer": sub, "unsloth.trainers": legacy,
                   "trl": trl, "datasets": datasets, "torch": torch}
        with tempfile.TemporaryDirectory() as tmp:
            args = trainer.build_arg_parser().parse_args([
                "--stage", "ocr_extraction", "--train-jsonl", "train", "--val-jsonl", "val",
                "--output-dir", tmp, "--base-model", "unsloth/Qwen3.5-4B", "--max-seq-length", "4096"])
            with mock.patch.dict(sys.modules, modules), mock.patch.object(trainer, "_require_training_stack"), \
                 mock.patch.object(trainer, "load_train_records", side_effect=lambda *args: [sample()]):
                with self.assertRaises(StopBeforeTraining): trainer.train(args)
        self.assertEqual(events["load"][0], "unsloth/Qwen3.5-4B")
        self.assertEqual(events["load"][1]["max_seq_length"], 4096)
        self.assertTrue(events["for_training"])
        self.assertFalse(events["peft"]["finetune_vision_layers"])
        sft = events["sft"]
        self.assertIn("processing_class", sft)
        self.assertEqual(sft["args"].kwargs["max_length"], 4096)
        self.assertFalse(sft["args"].kwargs["remove_unused_columns"])
        self.assertTrue(sft["args"].kwargs["dataset_kwargs"]["skip_prepare_dataset"])
        self.assertTrue(events["collator"]["train_on_responses_only"])
        self.assertEqual(events["collator"]["instruction_part"], "<|im_start|>user\n")
        self.assertEqual(events["collator"]["response_part"], "<|im_start|>assistant\n")
        for key in ("train_dataset", "eval_dataset"):
            self.assertEqual(sft[key][0], "dataset")
            self.assertEqual(sft[key][1][0]["images"], ["data:image/png;base64,AAAA", "relative/page.png"])

    def test_text_path_formats_and_masks_without_vision_collator(self):
        events = {}
        class Tokenizer:
            def apply_chat_template(self, messages, **kwargs):
                return "formatted:" + messages[-1]["content"]
        class Language:
            @staticmethod
            def from_pretrained(name, **kwargs): return object(), Tokenizer()
            @staticmethod
            def for_training(model): return model
            @staticmethod
            def get_peft_model(model, **kwargs): return model
        class Config:
            def __init__(self, **kwargs): self.kwargs = kwargs
        class SFT:
            def __init__(self, **kwargs): events["sft"] = kwargs
            def train(self): raise StopBeforeTraining()
        class Dataset:
            @staticmethod
            def from_list(rows): return ("dataset", rows)
        def response_only(obj, **kwargs):
            events["mask"] = kwargs
            return obj
        unsloth=types.ModuleType("unsloth"); unsloth.FastVisionModel=Language; unsloth.FastLanguageModel=Language
        chat=types.ModuleType("unsloth.chat_templates"); chat.train_on_responses_only=response_only
        trl=types.ModuleType("trl"); trl.SFTConfig=Config; trl.SFTTrainer=SFT
        datasets=types.ModuleType("datasets"); datasets.Dataset=Dataset
        modules={"unsloth":unsloth, "unsloth.chat_templates":chat, "trl":trl, "datasets":datasets}
        record={"messages":[{"role":"user", "content":"input"}, {"role":"assistant", "content":"answer"}]}
        with tempfile.TemporaryDirectory() as tmp:
            args=trainer.build_arg_parser().parse_args(["--stage","content_break_detect", "--train-jsonl","train", "--output-dir",tmp])
            with mock.patch.dict(sys.modules, modules), mock.patch.object(trainer, "_require_training_stack"), \
                 mock.patch.object(trainer, "load_train_records", return_value=[record]):
                with self.assertRaises(StopBeforeTraining): trainer.train(args)
        self.assertEqual(events["sft"]["train_dataset"], ("dataset", [{"text":"formatted:answer"}]))
        self.assertIsNone(events["sft"]["eval_dataset"])
        self.assertEqual(events["mask"]["response_part"], "<|im_start|>assistant\n")


@unittest.skipUnless(os.environ.get("KODEX_QWEN_CPU_PROCESSOR_PATH"),
                     "set KODEX_QWEN_CPU_PROCESSOR_PATH for optional CPU collator test")
class TestRealQwenCollator(unittest.TestCase):
    def test_real_processor_decodes_image_and_masks_prompt(self):
        import base64
        import io
        import torch
        from datasets import Dataset
        from PIL import Image
        from transformers import AutoConfig, AutoProcessor, GenerationConfig, PreTrainedModel
        from trl import SFTConfig, SFTTrainer
        from unsloth_zoo.vision_utils import UnslothVisionDataCollator

        path = os.environ["KODEX_QWEN_CPU_PROCESSOR_PATH"]
        processor = AutoProcessor.from_pretrained(path, local_files_only=True)
        config = AutoConfig.from_pretrained(path, local_files_only=True)
        class Model(PreTrainedModel):
            def __init__(self, model_config):
                super().__init__(model_config)
                self.embedding = torch.nn.Embedding(10, 2)
                self.max_seq_length = 2048
                self.generation_config = GenerationConfig()
            def get_input_embeddings(self): return self.embedding
            def forward(self, input_ids=None, attention_mask=None, labels=None, **kwargs):
                return {"loss": self.embedding.weight.sum() * 0}
        image = io.BytesIO()
        Image.new("RGB", (56, 56), "white").save(image, format="PNG")
        url = "data:image/png;base64," + base64.b64encode(image.getvalue()).decode()
        record = {"messages": [
            {"role": "system", "content": "SYSTEM SECRET"},
            {"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": url}},
                {"type": "text", "text": "USER PROMPT"}]},
            {"role": "assistant", "content": '{"content_blocks": []}'},
        ]}
        normalized = trainer._prepare_unsloth_vision(record)
        dataset = Dataset.from_list([normalized])
        self.assertEqual(dataset[0]["images"], [url])
        model = Model(config)
        collator = UnslothVisionDataCollator(
            model, processor, resize="min", max_seq_length=2048,
            train_on_responses_only=True, instruction_part="<|im_start|>user\n",
            response_part="<|im_start|>assistant\n")
        with tempfile.TemporaryDirectory() as tmp:
            args = SFTConfig(
                output_dir=tmp, per_device_train_batch_size=1,
                remove_unused_columns=False, dataset_text_field="",
                dataset_kwargs={"skip_prepare_dataset": True}, max_length=2048,
                report_to="none", bf16=False, fp16=False, use_cpu=True,
                dataloader_pin_memory=False)
            sft = SFTTrainer(model=model, processing_class=processor,
                             data_collator=collator, train_dataset=dataset,
                             eval_dataset=dataset, args=args)
            for loader in (sft.get_train_dataloader(), sft.get_eval_dataloader()):
                batch = next(iter(loader))
                labels = batch["labels"][0]
                supervised = processor.tokenizer.decode(labels[labels != -100].tolist())
                self.assertGreater(batch["pixel_values"].numel(), 0)
                self.assertIn("content_blocks", supervised)
                self.assertNotIn("SYSTEM SECRET", supervised)
                self.assertNotIn("USER PROMPT", supervised)


if __name__ == "__main__":
    unittest.main()
