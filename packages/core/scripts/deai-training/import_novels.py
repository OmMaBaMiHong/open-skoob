"""Import user-supplied human novels locally, preserving every decoded character.

These books are new OOD evaluation only. Supplying a manuscript for analysis is
not treated as commercial training permission or independent label verification.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import unicodedata

# Observed source headings are flush-left, occasionally one ASCII space, or
# prefixed by the apple marker. Body dialogue uses fullwidth indentation and
# quotation marks. Do not let arbitrary punctuation/indentation create a new
# chapter; excluded candidates remain in the preceding chapter's text.
CHAPTER = re.compile(r"^ ?(?:🍎 *)?(?:正文 *)?第(?P<number>[零〇一二三四五六七八九十百千万两0-9０-９]{1,20})[章回][^\r\n]{0,100}(?:\r?\n|$)", re.MULTILINE)
NUMBERED = re.compile(r"^(?P<number>[0-9]{1,5})-[^\r\n]{1,100}(?:\r?\n|$)", re.MULTILINE)


def chapter_number(value):
    value = unicodedata.normalize("NFKC", value)
    if value.isdecimal():
        return int(value)
    digits = dict(zip("零〇一二三四五六七八九两", [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 2]))
    if all(c in digits for c in value):
        return int("".join(str(digits[c]) for c in value))
    total, section, number = 0, 0, 0
    for c in value:
        if c in digits:
            number = digits[c]
        else:
            unit = {"十": 10, "百": 100, "千": 1000, "万": 10000}[c]
            if unit == 10000:
                total += (section + number) * unit
                section, number = 0, 0
            else:
                section += (number or 1) * unit
                number = 0
    return total + section + number


def find_headings(text):
    standard = list(CHAPTER.finditer(text))
    numbered = list(NUMBERED.finditer(text))
    return (numbered, "numeric-hyphen") if len(numbered) >= 10 and len(standard) < 10 else (standard, "ordinal-chapter")


def decode_book(raw):
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16"), "utf-16-bom"
    for encoding in ["utf-8-sig", "gb18030"]:
        try:
            return raw.decode(encoding), encoding
        except UnicodeDecodeError:
            continue
    raise ValueError("Unable to decode losslessly as UTF-8/GB18030; supply the actual encoding")


def chapter_spans(text):
    headings, _ = find_headings(text)
    starts = [m.start() for m in headings]
    if not starts:
        return [(0, len(text), "unsegmented-book")]
    spans = []
    if starts[0] > 0:
        spans.append((0, starts[0], "frontmatter"))
    spans.extend((start, starts[i + 1] if i + 1 < len(starts) else len(text), "chapter") for i, start in enumerate(starts))
    assert "".join(text[a:b] for a, b, _ in spans) == text
    return spans


def import_books(paths, output):
    if (output / "novel-manifest.json").exists():
        raise ValueError("Output already imported; use a new version to preserve provenance")
    output.mkdir(parents=True, exist_ok=True)
    books, total_chars, total_rows = [], 0, 0
    with (output / "human-novels.jsonl").open("w") as stream:
        for path in paths:
            raw = path.read_bytes()
            sha = hashlib.sha256(raw).hexdigest()
            text, encoding = decode_book(raw)
            if not text.strip():
                raise ValueError(f"Empty book: {path.name}")
            spans = chapter_spans(text)
            headings, heading_style = find_headings(text)
            numbers = [chapter_number(m.group("number")) for m in headings]
            anomalies = [{"headingIndex": i, "previousNumber": numbers[i - 1], "number": number,
                          "type": "duplicate-or-backward" if number <= numbers[i - 1] else "gap"}
                         for i, number in enumerate(numbers) if i and number != numbers[i - 1] + 1]
            author_match = re.search(r"(?:书籍作者|作\s*者)[\t ]*[:：][\t ]*([^\r\n]{1,50})", text[:1500])
            author = author_match.group(1).strip() if author_match else None
            author_id = hashlib.sha256(author.encode()).hexdigest() if author else None
            covered = 0
            lengths = []
            for index, (start, end, kind) in enumerate(spans):
                chapter = text[start:end]
                if not chapter:
                    continue
                row = {"id": f"user-human:{sha}:{index}", "text": chapter, "label": 0,
                       "groupId": f"book:{sha}", "bookId": sha, "bookTitle": path.stem,
                       "authorId": author_id, "authorProvenance": "file-preface-claim-unverified" if author else "unknown",
                       "promptFamily": None, "parentId": None,
                       "domain": "user-supplied-Chinese-novel", "generator": "human-user-confirmed",
                       "source": "user-supplied-local-file", "sha256": hashlib.sha256(chapter.encode()).hexdigest(),
                       "labelProvenance": "user-confirmed-human-not-independently-verified",
                       "rightsStatus": "local-evaluation-authorized-commercial-training-unspecified",
                       "split": "new-human-ood-test", "transform": "unspecified", "kind": kind,
                       "startChar": start, "endChar": end, "bookCharacters": len(text)}
                stream.write(json.dumps(row, ensure_ascii=False) + "\n")
                covered += len(chapter)
                total_rows += 1
                if kind == "chapter":
                    lengths.append(len(chapter))
            if covered != len(text):
                raise ValueError("Book character coverage failed")
            books.append({"bookTitle": path.stem, "sourceFilename": path.name, "sourceSha256": sha,
                          "encoding": encoding, "characters": len(text), "coveredCharacters": covered,
                          "coverage": covered / len(text), "units": len(spans),
                          "chapterUnits": len(lengths), "maxChapterCharacters": max(lengths, default=0),
                          "chapters2000to3000": sum(2000 <= n <= 3000 for n in lengths),
                          "chaptersOver3000": sum(n > 3000 for n in lengths),
                          "headingStyle": heading_style, "headingSequenceAnomalies": anomalies,
                          "anomalyHandling": "retained all spans; no chapter or text silently dropped",
                          "authorId": author_id, "authorProvenance": "file-preface-claim-unverified" if author else "unknown",
                          "labelProvenance": "user-confirmed-human-not-independently-verified",
                          "rightsStatus": "local-evaluation-authorized-commercial-training-unspecified"})
            total_chars += len(text)
            print(f"Imported {path.name}: {len(text)} characters, {len(spans)} units, coverage=100%", flush=True)
    manifest = {"version": "user-human-novels-v2-heading-style", "purpose": "new human-only OOD evaluation, never training",
                "books": books, "bookFiles": len(books), "uniqueBooks": len({b["sourceSha256"] for b in books}),
                "units": total_rows, "characters": total_chars, "characterCoverage": 1.0,
                "limitations": ["Labels are user-confirmed, not independently verified",
                                "Author names inferred from file-preface claims; identities and cross-book independence unverified",
                                "No AI positives; this corpus cannot estimate AI recall or full accuracy",
                                "No commercial training rights assumed"],
                "commercialRelease": "blocked"}
    (output / "novel-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--files-manifest", type=Path, help="Local JSON array of exact authorized input paths")
    parser.add_argument("files", nargs="*", type=Path)
    args = parser.parse_args()
    paths = args.files + ([Path(p["path"] if isinstance(p, dict) else p) for p in json.loads(args.files_manifest.read_text())] if args.files_manifest else [])
    if not paths:
        parser.error("Supply input paths")
    print(json.dumps(import_books(paths, args.output), ensure_ascii=False, indent=2))
