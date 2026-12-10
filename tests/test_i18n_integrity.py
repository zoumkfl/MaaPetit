from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
TRANSLATABLE_FIELDS = {"welcome", "description", "contact", "label", "pattern_msg", "min_filled_msg"}
LOCALE_ENTRY_RE = re.compile(
    r"""^[ \t]*(?:(?P<key>[\w$]+|"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+'):\s*"""
    r"""(?:(?P<object>\{)|(?P<value>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))"""
    r"""|(?P<end>\}),?[ \t]*$)""",
    re.MULTILINE,
)
INTERPOLATION_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")


def _parse_locale_placeholders(source: str) -> dict[str, list[str]]:
    path: list[str] = []
    translations: dict[str, list[str]] = {}
    # The locale modules contain nested objects with string leaves.
    for entry in LOCALE_ENTRY_RE.finditer(source):
        if entry["end"]:
            if not path:
                raise AssertionError("Unmatched closing brace while parsing locale file")
            path.pop()
            continue
        key = entry["key"].strip("'\"")
        if entry["object"]:
            path.append(key)
        else:
            translations[".".join([*path, key])] = sorted(INTERPOLATION_RE.findall(entry["value"]))
    if path:
        raise AssertionError(f"Unclosed locale object path(s): {path}")
    return translations


def _client_locale_placeholders(locale: str) -> dict[str, list[str]]:
    source = (ROOT / f"client/src/i18n/locales/{locale}.ts").read_text(encoding="utf-8")
    return _parse_locale_placeholders(source)


def _read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _collect_dollar_keys(node, found: set[str], raw_cjk: list[tuple[str, str]], path: str = ""):
    if isinstance(node, list):
        for idx, item in enumerate(node):
            _collect_dollar_keys(item, found, raw_cjk, f"{path}[{idx}]")
    elif isinstance(node, dict):
        for key, value in node.items():
            sub_path = f"{path}.{key}" if path else key
            if isinstance(value, str) and key in TRANSLATABLE_FIELDS:
                if value.startswith("$"):
                    found.add(value[1:])
                elif CJK_RE.search(value):
                    raw_cjk.append((sub_path, value))
            else:
                _collect_dollar_keys(value, found, raw_cjk, sub_path)


class I18nIntegrityTests(unittest.TestCase):
    def test_client_locales_match_keys_and_interpolations(self):
        reference = _client_locale_placeholders("zh-CN")
        self.assertIn("logs.messages.scheduleStarted", reference)
        self.assertIn("handbook.labels.starsea-snow", reference)
        self.assertIn("handbook.labels.starsea-hexia", reference)
        self.assertIn("handbook.labels.starsea-tafa", reference)
        for locale in ("en-US", "zh-TW", "ja-JP", "ko-KR"):
            with self.subTest(locale=locale):
                actual = _client_locale_placeholders(locale)
                self.assertSetEqual(set(actual), set(reference))
                differences = {key: actual[key] for key in reference if actual[key] != reference[key]}
                self.assertEqual(differences, {}, "Interpolation placeholders differ from zh-CN")

    def test_locale_parser_supports_quoted_hyphenated_objects_and_detects_imbalance(self):
        sample = (
            "export default {\n"
            "  outer: {\n"
            '    "hyphen-group": {\n'
            '      "leaf-a": "Hello {{user}}",\n'
            "    },\n"
            "    after: 'Done',\n"
            "  },\n"
            "};\n"
        )
        parsed = _parse_locale_placeholders(sample)
        self.assertEqual(
            parsed,
            {
                "outer.hyphen-group.leaf-a": ["user"],
                "outer.after": [],
            },
        )
        with self.assertRaises(AssertionError):
            _parse_locale_placeholders("export default {\n  a: '1',\n  },\n};\n")
        with self.assertRaises(AssertionError):
            _parse_locale_placeholders("export default {\n  outer: {\n    a: '1',\n};\n")

    def test_ci_change_filters_cover_client_tests_locales_and_build_workflow(self):
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn(r"^client/(src|public|tests)/", ci_text)
        self.assertIn(r"(?:vite|vitest)\.config\..*", ci_text)
        self.assertIn(r"|^client/src/i18n/locales/.*\.ts$", ci_text)
        self.assertIn(r"|^\.github/workflows/build-(?:windows|linux)\.yml$", ci_text)

    def test_interface_languages_complete_and_clean(self):
        interface = _read_json(ROOT / "interface.json")
        languages = interface.get("languages")
        self.assertIsInstance(languages, dict)
        self.assertIn("zh_cn", languages)
        self.assertIn("en_us", languages)

        zh = _read_json(ROOT / languages["zh_cn"])
        en = _read_json(ROOT / languages["en_us"])

        self.assertEqual(set(zh.keys()), set(en.keys()), "zh_cn and en_us key sets must match")

        cjk_in_en = {k: v for k, v in en.items() if CJK_RE.search(v)}
        self.assertEqual(cjk_in_en, {}, f"Unexpected CJK characters in en_us.json: {cjk_in_en}")

        referenced: set[str] = set()
        raw_cjk: list[tuple[str, str]] = []
        _collect_dollar_keys(interface, referenced, raw_cjk, "interface.json")
        for imported in interface.get("import", []):
            _collect_dollar_keys(_read_json(ROOT / imported), referenced, raw_cjk, imported)

        self.assertEqual(raw_cjk, [], f"Untranslated CJK text in interface/tasks/options: {raw_cjk}")
        missing_zh = referenced - set(zh.keys())
        missing_en = referenced - set(en.keys())
        unused_zh = set(zh.keys()) - referenced
        self.assertEqual(missing_zh, set(), f"Missing keys in zh_cn.json: {sorted(missing_zh)}")
        self.assertEqual(missing_en, set(), f"Missing keys in en_us.json: {sorted(missing_en)}")
        self.assertEqual(unused_zh, set(), f"Unused keys in zh_cn.json: {sorted(unused_zh)}")

    def test_cuisine_recipes_en_covers_all_dishes(self):
        recipes_src = (ROOT / "client/src/utils/cuisineRecipes.ts").read_text(encoding="utf-8")
        marker = "export const CUISINE_RECIPES: ReadonlyArray<CuisineRecipe> = "
        start = recipes_src.index(marker) + len(marker)
        end = recipes_src.index(";\n\nfunction isZhLocale")
        recipes = json.loads(recipes_src[start:end])

        en_src = (ROOT / "client/src/utils/cuisineRecipesEn.ts").read_text(encoding="utf-8")
        missing_names = [r["name"] for r in recipes if f"'{r['name']}':" not in en_src]
        self.assertEqual(missing_names, [], f"Missing English dish names: {missing_names}")

        missing_notes = sorted({r["note"] for r in recipes if r["note"] and f"'{r['note']}':" not in en_src})
        self.assertEqual(missing_notes, [], f"Missing English recipe notes: {missing_notes}")

        missing_buffs = sorted({r["buffLabel"] for r in recipes if r["buffLabel"] and f"'{r['buffLabel']}':" not in en_src})
        self.assertEqual(missing_buffs, [], f"Missing English buff labels: {missing_buffs}")

        missing_slots = sorted({
            slot["label"]
            for r in recipes
            for slot in r["ingredients"]
            if f"'{slot['label']}':" not in en_src
        })
        self.assertEqual(missing_slots, [], f"Missing English slot labels: {missing_slots}")

        missing_tags = sorted({
            tag
            for r in recipes
            for tag in r["tags"]
            if f"'{tag}':" not in en_src
        })
        self.assertEqual(missing_tags, [], f"Missing English tag labels: {missing_tags}")

        ids = [r["id"] for r in recipes]
        self.assertEqual(len(ids), len(set(ids)), "Duplicate recipe IDs found")
        self.assertEqual(
            [r["name"] for r in recipes if r["stamina"] is None],
            [],
            "All recipes should have confirmed stamina values",
        )
        self.assertEqual(
            [r["name"] for r in recipes if "price" in r],
            [],
            "Recipes should derive material cost dynamically instead of hardcoding static price",
        )
        self.assertEqual(
            [
                r["name"]
                for r in recipes
                if r.get("buffChance") is not None
                and (not isinstance(r["buffChance"], int) or not (1 <= r["buffChance"] <= 100))
            ],
            [],
            "Buff chances must be null or integer percentages between 1 and 100",
        )

if __name__ == "__main__":
    unittest.main()
