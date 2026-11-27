import unittest
from dataset import assign_splits, digest, normalized
from evaluate import choose_threshold, release_gate, wilson, cluster_false_positive_interval
from neural import segment_characters, prepare
from import_novels import chapter_spans, chapter_number, decode_book


def row(identifier, text, split="train", label=0, **kwargs):
    return dict(id=identifier, text=text, officialSplit=split, label=label,
                normalizedHash=digest(normalized(text)), **kwargs)


class DataTests(unittest.TestCase):
    def test_book_and_prompt_transitive_connections_stay_together(self):
        clean, _ = assign_splits([
            row("a", "人类第一章", bookId="book-a"),
            row("b", "人类第二章", bookId="book-a", promptFamily="prompt-a"),
            row("c", "模型改写第二章", label=1, promptFamily="prompt-a"),
        ])
        self.assertEqual(len({r["split"] for r in clean}), 1)
        self.assertEqual(len({r["groupId"] for r in clean}), 1)

    def test_cross_official_split_quarantines_connected_group(self):
        clean, quarantine = assign_splits([
            row("a", "原始文本", bookId="book-a"),
            row("b", "原始文本", split="test"),
            row("c", "本书另一章", bookId="book-a"),
        ])
        self.assertFalse(clean)
        self.assertEqual(len(quarantine), 3)

    def test_label_conflict_is_not_arbitrarily_resolved(self):
        clean, quarantine = assign_splits([row("a", "一模一样"), row("b", "一模一样", label=1)])
        self.assertFalse(clean)
        self.assertTrue(all(r["quarantineReason"] == "conflicting-labels" for r in quarantine))

    def test_near_duplicate_in_test_quarantines_train(self):
        clean, quarantine = assign_splits([row("a", "近重复甲"), row("b", "近重复乙", split="test")], [(0, 1)])
        self.assertFalse(clean)
        self.assertEqual(len(quarantine), 2)

    def test_official_validation_and_test_never_become_training(self):
        clean, _ = assign_splits([row("v", "验证文本", split="validation"), row("t", "测试文本", split="test")])
        self.assertEqual({r["split"] for r in clean}, {"validation", "test"})

    def test_threshold_calibration_is_independent_of_test(self):
        threshold = choose_threshold([0, 0, 1, 1], [0.1, 0.3, 0.8, 0.9])
        self.assertGreater(threshold, 0.3)
        self.assertLess(threshold, 0.8)
        # There is intentionally no test-label argument to threshold fitting.
        self.assertEqual(threshold, choose_threshold([0, 0, 1, 1], [0.1, 0.3, 0.8, 0.9]))

    def test_perfect_tiny_benchmark_does_not_release(self):
        result = release_gate({"humanGroups": 10, "humanGroupFprWilson95": wilson(0, 10), "aiRecall": 1.0})
        self.assertEqual(result["status"], "blocked")
        self.assertIn("commercial-dataset-rights-unresolved", result["reasons"])
        self.assertIn("chapter-fpr-cluster-interval-missing", result["reasons"])

    def test_cluster_bootstrap_does_not_treat_chapters_as_independent(self):
        result = cluster_false_positive_interval([(0, 1000), (1000, 1000)])
        self.assertEqual(result["groups"], 2)
        self.assertEqual(result["interval95"], [0.0, 1.0])

    def test_zero_errors_keep_source_guard_instead_of_claiming_zero_risk(self):
        result = cluster_false_positive_interval([(0, 1000)] * 18)
        self.assertEqual(result["interval95"], [0.0, 0.0])
        self.assertGreater(result["zeroErrorSourceGuardUpper95"], 0.01)

    def test_neural_segmenter_covers_3000_chinese_characters_and_emoji_tail(self):
        class CharacterTokenizer:
            def encode(self, text, add_special_tokens=False):
                return [ord(c) for c in text]
        text = "这是完整章节正文。" * 334 + "\n最后不能丢失😀"
        segments = segment_characters(text, CharacterTokenizer(), 512)
        self.assertGreater(len(text), 3000)
        self.assertGreater(len(segments), 1)
        self.assertEqual(segments[-1]["end"], len(text))
        self.assertEqual("".join(text[s["start"]:s["end"]] for s in segments), text)
        self.assertTrue(all(len(s["ids"]) <= 512 for s in segments))

    def test_mixed_training_rejected_even_when_spans_present(self):
        mixed = {"id": "mixed", "text": "人工加模型", "label": 1, "transform": "mixed", "spans": [{"start": 0, "end": 2, "label": 0}]}
        with self.assertRaisesRegex(ValueError, "evaluation-only"):
            prepare([mixed], None, 512, for_training=True)

    def test_mixed_evaluation_does_not_require_span_labels(self):
        class Tokenizer:
            def encode(self, text, add_special_tokens=False):
                return list(range(len(text)))
        mixed = {"id": "mixed", "text": "人工加模型", "label": 1, "transform": "mixed"}
        self.assertEqual(len(prepare([mixed], Tokenizer(), 512)), 1)

    def test_novel_import_retains_prefix_emoji_header_and_tail(self):
        text = "书籍资料\n作者：测试\n🍎 第一章 开头\n正文甲\n🍎 第二章 结尾\n尾部😀"
        spans = chapter_spans(text)
        self.assertEqual([kind for _, _, kind in spans], ["frontmatter", "chapter", "chapter"])
        self.assertEqual("".join(text[a:b] for a, b, _ in spans), text)

    def test_numeric_heading_does_not_split_body_first_section(self):
        text = "说明\n" + "".join(f"{i}-标题\n    第一节课结束。\n" for i in range(1, 12))
        spans = chapter_spans(text)
        self.assertEqual(len(spans), 12)
        self.assertEqual("".join(text[a:b] for a, b, _ in spans), text)

    def test_quoted_or_indented_body_heading_stays_in_original_chapter(self):
        text = "第一章 开始\n正文\n　　第一章是他看的故事。\n　　“第二章在哪里？”\n　　——【第一章】\n 第二章 后续\n完整尾部"
        spans = chapter_spans(text)
        self.assertEqual(len(spans), 2)
        self.assertEqual("".join(text[a:b] for a, b, _ in spans), text)
        self.assertIn("第一章是他看的故事", text[spans[0][0]:spans[0][1]])

    def test_chinese_chapter_numbers_and_lossless_decoding(self):
        self.assertEqual(chapter_number("一千一百三十"), 1130)
        self.assertEqual(chapter_number("一百五十八"), 158)
        self.assertEqual(chapter_number("２１３"), 213)
        text = "测试稀有字𠮷以及结尾"
        self.assertEqual(decode_book(text.encode("utf-8-sig"))[0], text)


if __name__ == "__main__":
    unittest.main()
