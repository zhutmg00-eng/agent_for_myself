"""Read-only acceptance oracle for the synthetic IANA 404/503 workflow.

py -3 scripts/verify_iana_workbook.py result.xlsx --sheet Sheet1
py -3 scripts/verify_iana_workbook.py result.xlsx --sheet Sheet1 --baseline before.xlsx --guard-sheet Guard
py -3 scripts/verify_iana_workbook.py --self-test

The model does not receive this script. Source used for the independent oracle:
https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml
This checks the saved file, not the model's tool choices or the application's UI.
"""

import argparse
from decimal import Decimal, InvalidOperation
from io import BytesIO
from pathlib import PurePosixPath
import posixpath
import re
import sys
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


class CheckError(ValueError):
    pass


def local(tag):
    return tag.rsplit("}", 1)[-1]


def member(z, path):
    info = z.getinfo(path)
    if info.file_size > 32 * 1024 * 1024:
        raise CheckError(f"Member too large for this synthetic fixture: {path!r}")
    return ET.fromstring(z.read(info))


def rich_text(node):
    # Join the display runs only; ignore phonetic pronunciations and style metadata.
    if node is None:
        return ""
    return "".join(c.text or "" for child in node
                   for c in ([child] if local(child.tag) == "t" else
                             child.findall("{*}t") if local(child.tag) == "r" else []))


def scan(z):
    book = member(z, "xl/workbook.xml")
    rels = member(z, "xl/_rels/workbook.xml.rels")
    targets = {}
    strings = []
    for r in rels:
        if r.get("TargetMode") == "External":
            continue
        raw = r.attrib["Target"]
        target = posixpath.normpath(raw.lstrip("/") if raw.startswith("/")
                                    else posixpath.join("xl", raw))
        if ".." in PurePosixPath(target).parts:
            raise CheckError("Unsafe package member name")
        targets[r.attrib["Id"]] = target
        if r.get("Type", "").endswith("/sharedStrings"):
            strings = [rich_text(si) for si in member(z, target).findall("{*}si")]
    sheets = {}
    for s in book.findall("./{*}sheets/{*}sheet"):
        rid = next((v for k, v in s.attrib.items() if local(k) == "id"), None)
        if s.get("name") in sheets or rid not in targets:
            raise CheckError("Duplicate worksheet name or missing sheet relationship")
        sheets[s.attrib["name"]] = targets[rid]
    if not sheets:
        raise CheckError("No worksheets found")
    return sheets, strings


def cells(z, path, strings):
    result = {}
    seen = set()
    for c in member(z, path).findall("./{*}sheetData/{*}row/{*}c"):
        addr = c.get("r", "").upper()
        if not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", addr) or addr in seen:
            raise CheckError(f"Missing, invalid or duplicate cell address: {addr!r}")
        seen.add(addr)
        f = c.find("{*}f")
        value = c.findtext("{*}v", default="")
        kind = c.get("t", "n")
        if f is not None:
            result[addr] = ("formula", f.text or "", tuple(sorted(f.attrib.items())), kind, value)
            continue
        if kind == "s":
            if not value.isdecimal() or int(value) >= len(strings):
                raise CheckError(f"{addr}: invalid shared string ID")
            val = ("text", strings[int(value)])
        elif kind == "inlineStr":
            val = ("text", rich_text(c.find("{*}is")))
        elif kind == "n" and value:
            try:
                number = Decimal(value)
            except InvalidOperation as e:
                raise CheckError(f"{addr}: invalid number") from e
            if not number.is_finite():
                raise CheckError(f"{addr}: nonfinite number")
            val = ("number", number)
        else:
            val = ("text" if kind == "str" else kind, value)
        if val[1] != "":
            result[addr] = val
    return result


def sheet_cells(z, metadata, name):
    sheets, strings = metadata
    if name not in sheets:
        raise CheckError(f"Worksheet not found: {name!r}")
    return cells(z, sheets[name], strings)


def verify(source, sheet=None, baseline=None, guards=()):
    if bool(guards) != bool(baseline):
        raise CheckError("--guard-sheet and --baseline must be used together")
    expected = {"A1": "状态码", "B1": "官方英文名称", "A2": 404, "B2": "Not Found",
                "A3": 503, "B3": "Service Unavailable"}
    with ZipFile(source) as current:
        meta = scan(current)
        sheet = sheet if sheet is not None else next(iter(meta[0]))
        actual = sheet_cells(current, meta, sheet)
        if set(actual) != set(expected):
            raise CheckError(f"{sheet}: missing={sorted(expected.keys() - actual.keys())}; "
                             f"unexpected={sorted(actual.keys() - expected.keys())}")
        for addr, wanted in expected.items():
            allowed = [("text", str(wanted))]
            if isinstance(wanted, int):
                allowed.append(("number", Decimal(wanted)))
            if actual[addr] not in allowed:
                raise CheckError(f"{sheet}!{addr}: expected {wanted!r}, got {actual[addr]!r}")
        if guards:
            with ZipFile(baseline) as before:
                original = scan(before)
                for name in guards:
                    if name == sheet:
                        raise CheckError("Guard and result sheet must be distinct")
                    if sheet_cells(current, meta, name) != sheet_cells(before, original, name):
                        raise CheckError(f"Guard sheet cell contents changed: {name}")
    return sheet


def self_test():
    from xml.sax.saxutils import escape

    def cell(addr, text, kind="text"):
        if kind == "text":
            return f'<c r="{addr}" t="inlineStr"><is><t>{escape(text)}</t></is></c>'
        return f'<c r="{addr}">{text}</c>'

    expected = [
        cell("A1", "状态码"), cell("B1", "<v>0</v>", "raw").replace('r="B1"', 'r="B1" t="s"'),
        cell("A2", "<v>404</v>", "raw"), cell("B2", "Not Found"),
        cell("A3", "503"), cell("B3", "Service Unavailable")]
    sentinel = cell("D8", "=keep")

    def fixture(data, guard=sentinel):
        buf = BytesIO()
        with ZipFile(buf, "w") as z:
            z.writestr("xl/workbook.xml", '<workbook xmlns:r="urn:relationships"><sheets>'
                       '<sheet name="Result" r:id="r1"/><sheet name="Guard" r:id="r2"/>'
                       '</sheets></workbook>')
            z.writestr("xl/_rels/workbook.xml.rels", '<Relationships>'
                       '<Relationship Id="r1" Target="worksheets/s1.xml" Type="test/worksheet"/>'
                       '<Relationship Id="r2" Target="/xl/worksheets/s2.xml" Type="test/worksheet"/>'
                       '<Relationship Id="r3" Target="strings.xml" Type="test/sharedStrings"/>'
                       '</Relationships>')
            z.writestr("xl/strings.xml", '<sst><si><r><t>官方</t></r><r><t>英文名称</t></r>'
                       '<rPh><t>ignored</t></rPh></si></sst>')
            for filename, lines in [("s1", data), ("s2", [guard])]:
                rows = {}
                for line in lines:
                    idx = re.search(r'r="[A-Z]+([0-9]+)"', line).group(1)
                    rows.setdefault(idx, []).append(line)
                xml = "".join(f'<row r="{idx}">{"".join(items)}</row>' for idx, items in rows.items())
                z.writestr(f"xl/worksheets/{filename}.xml",
                           f"<worksheet><sheetData>{xml}</sheetData></worksheet>")
        buf.seek(0)
        return buf

    n = 0
    def check(data, ok, guard=sentinel, sheet="Result"):
        nonlocal n
        try:
            verify(fixture(data, guard), sheet, fixture([]), ["Guard"])
        except CheckError:
            if ok:
                raise
        else:
            if not ok:
                raise AssertionError("Invalid synthetic fixture accepted")
        n += 1

    check(expected, True)
    check(expected + [cell("D8", "", "raw")], True)  # styled/empty cell is not a spill
    check([], False)
    check(expected[:-1], False)
    check(expected + [cell("C2", "spill")], False)
    check(expected + [cell("C2", "<f>1+1</f>", "raw")], False)
    check(expected[:-1] + [cell("B3", "Service unavailable")], False)
    check(expected[:2] + [cell("A2", "<f>403+1</f><v>404</v>", "raw")] + expected[3:], False)
    check(expected, False, guard=cell("D8", "changed"))
    check(expected, False, sheet="Absent")
    check(expected + [expected[0]], False)
    print(f"PASS: {n} in-memory acceptance-oracle cases")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("file", nargs="?")
    ap.add_argument("--sheet", help="expected result name; defaults to the first sheet in workbook order")
    ap.add_argument("--baseline", "--guard-source", help="original workbook for the guard comparison")
    ap.add_argument("--guard-sheet", action="append", default=[],
                    help="compare stored cell contents/formulas, not formatting; may repeat")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    try:
        if args.self_test:
            self_test()
        elif not args.file:
            ap.error("supply a workbook or --self-test")
        else:
            name = verify(args.file, args.sheet, args.baseline, args.guard_sheet)
            print(f"PASS: {name}!A1:B3, 6 exact values, no formulas or extra values; "
                  f"{len(args.guard_sheet)} guard sheet(s) checked")
    except (BadZipFile, OSError, KeyError, ET.ParseError, CheckError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        sys.exit(1)
