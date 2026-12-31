#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import re
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor


BODY_FONT = "Microsoft YaHei"
CODE_FONT = "Consolas"
NAVY = RGBColor(23, 54, 93)
BLUE = RGBColor(31, 78, 121)
SLATE = RGBColor(64, 76, 88)
GRAY = RGBColor(102, 112, 122)
GREEN = RGBColor(30, 126, 52)
RED = RGBColor(192, 40, 28)
AMBER = RGBColor(191, 111, 0)


def set_run_fonts(run, name: str, size: float | None = None) -> None:
    run.font.name = name
    r_pr = run._element.get_or_add_rPr()
    r_fonts = r_pr.get_or_add_rFonts()
    for attribute in ("ascii", "hAnsi", "eastAsia", "cs"):
        r_fonts.set(qn(f"w:{attribute}"), name)
    if size is not None:
        run.font.size = Pt(size)


def configure_style(
    style,
    *,
    name: str,
    size: float,
    bold: bool | None = None,
    color: RGBColor | None = None,
) -> None:
    style.font.name = name
    style.font.size = Pt(size)
    if bold is not None:
        style.font.bold = bold
    if color is not None:
        style.font.color.rgb = color
    r_pr = style.element.get_or_add_rPr()
    r_fonts = r_pr.get_or_add_rFonts()
    for attribute in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
        r_fonts.attrib.pop(qn(f"w:{attribute}"), None)
    for attribute in ("ascii", "hAnsi", "eastAsia", "cs"):
        r_fonts.set(qn(f"w:{attribute}"), name)


def clean_markdown(text: str) -> str:
    return text.replace("**", "").replace("`", "").replace(r"\|", "|").strip()


def format_report_title(text: str) -> str:
    parts = [part.strip() for part in re.split(r"[｜|]", text) if part.strip()]
    if len(parts) == 2:
        return f"{parts[0]}：{parts[1]}"
    return " ".join(parts) if parts else text


def format_metadata(text: str) -> str:
    return re.sub(r"\s*[｜|]\s*", "；", text).strip()


def format_heading_2(text: str) -> str:
    parts = [part.strip() for part in re.split(r"[｜|]", text) if part.strip()]
    if len(parts) == 2 and parts[1].endswith("店"):
        return f"{parts[0]}：{parts[1]}"
    if len(parts) == 3:
        return f"{parts[0]}（{parts[1]}，{parts[2]}）"
    return "，".join(parts) if parts else text


def add_inline_runs(
    paragraph,
    text: str,
    *,
    size: float | None = None,
    bold: bool = False,
    color: RGBColor | None = None,
) -> None:
    tokens = re.split(r"(\*\*.+?\*\*|`[^`]+`)", text)
    for token in tokens:
        if not token:
            continue
        if token.startswith("**") and token.endswith("**"):
            run = paragraph.add_run(token[2:-2])
            set_run_fonts(run, BODY_FONT, size)
            run.bold = True
        elif token.startswith("`") and token.endswith("`"):
            run = paragraph.add_run(token[1:-1])
            set_run_fonts(run, CODE_FONT, (size or 10.3) - 0.7)
            run.bold = bold
        else:
            run = paragraph.add_run(token)
            set_run_fonts(run, BODY_FONT, size)
            run.bold = bold
        if color is not None:
            run.font.color.rgb = color


def set_cell_shading(cell, fill: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    for existing in tc_pr.findall(qn("w:shd")):
        tc_pr.remove(existing)
    shading = OxmlElement("w:shd")
    shading.set(qn("w:fill"), fill)
    tc_pr.append(shading)


def set_table_borders(table) -> None:
    tbl_pr = table._tbl.tblPr
    for existing in tbl_pr.findall(qn("w:tblBorders")):
        tbl_pr.remove(existing)
    borders = OxmlElement("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        element = OxmlElement(f"w:{edge}")
        element.set(qn("w:val"), "single")
        element.set(qn("w:sz"), "4")
        element.set(qn("w:space"), "0")
        element.set(qn("w:color"), "D9D9D9")
        borders.append(element)
    tbl_pr.append(borders)


def set_cell_margins(cell, *, top: int = 55, start: int = 70, bottom: int = 55, end: int = 70) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    margins = tc_pr.first_child_found_in("w:tcMar")
    if margins is None:
        margins = OxmlElement("w:tcMar")
        tc_pr.append(margins)
    for edge, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = margins.find(qn(f"w:{edge}"))
        if node is None:
            node = OxmlElement(f"w:{edge}")
            margins.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def mark_row_cant_split(row) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    node = OxmlElement("w:cantSplit")
    tr_pr.append(node)


def mark_header_row(row) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    header = OxmlElement("w:tblHeader")
    header.set(qn("w:val"), "true")
    tr_pr.append(header)


def add_page_number_field(paragraph) -> None:
    paragraph.add_run("第 ")
    run = paragraph.add_run()
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instruction = OxmlElement("w:instrText")
    instruction.set(qn("xml:space"), "preserve")
    instruction.text = "PAGE"
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    run._r.append(begin)
    run._r.append(instruction)
    run._r.append(end)
    set_run_fonts(run, BODY_FONT, 8)
    paragraph.add_run(" 页")


def configure_document(document: Document, report_title: str) -> None:
    section = document.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width = Cm(29.7)
    section.page_height = Cm(21.0)
    section.top_margin = Cm(1.25)
    section.bottom_margin = Cm(1.2)
    section.left_margin = Cm(1.25)
    section.right_margin = Cm(1.25)
    section.header_distance = Cm(0.55)
    section.footer_distance = Cm(0.55)

    configure_style(document.styles["Normal"], name=BODY_FONT, size=10.3, color=SLATE)
    normal_format = document.styles["Normal"].paragraph_format
    normal_format.line_spacing = 1.12
    normal_format.space_before = Pt(0)
    normal_format.space_after = Pt(3)

    title_style = document.styles["Title"]
    configure_style(title_style, name=BODY_FONT, size=20, bold=True, color=NAVY)
    for border in title_style.element.xpath("./w:pPr/w:pBdr/w:bottom"):
        border.set(qn("w:val"), "nil")
    title_style.paragraph_format.space_after = Pt(4)
    title_style.paragraph_format.keep_with_next = True

    heading_1 = document.styles["Heading 1"]
    configure_style(heading_1, name=BODY_FONT, size=14, bold=True, color=NAVY)
    heading_1.paragraph_format.space_before = Pt(11)
    heading_1.paragraph_format.space_after = Pt(5)
    heading_1.paragraph_format.keep_with_next = True

    heading_2 = document.styles["Heading 2"]
    configure_style(heading_2, name=BODY_FONT, size=11.5, bold=True, color=BLUE)
    heading_2.paragraph_format.space_before = Pt(8)
    heading_2.paragraph_format.space_after = Pt(3)
    heading_2.paragraph_format.keep_with_next = True

    list_style = document.styles["List Bullet"]
    configure_style(list_style, name=BODY_FONT, size=10.1, color=SLATE)
    list_style.paragraph_format.space_after = Pt(2.5)
    list_style.paragraph_format.line_spacing = 1.08

    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.LEFT
    usable_width = section.page_width - section.left_margin - section.right_margin
    footer_style = document.styles["Footer"]
    footer_p_pr = footer_style.element.get_or_add_pPr()
    for tabs in footer_p_pr.findall(qn("w:tabs")):
        footer_p_pr.remove(tabs)
    footer.paragraph_format.tab_stops.add_tab_stop(usable_width, WD_TAB_ALIGNMENT.RIGHT)
    label = footer.add_run(report_title)
    set_run_fonts(label, BODY_FONT, 8)
    label.font.color.rgb = GRAY
    footer.add_run("\t")
    add_page_number_field(footer)
    for run in footer.runs:
        set_run_fonts(run, BODY_FONT, 8)
        run.font.color.rgb = GRAY


def split_table_row(line: str) -> list[str]:
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|"):
        text = text[:-1]
    return [clean_markdown(part) for part in re.split(r"(?<!\\)\|", text)]


def is_separator_row(cells: list[str]) -> bool:
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", cell.strip()) for cell in cells)


def column_widths(header: list[str], count: int) -> list[float]:
    preferred = {
        "店铺": 1.55,
        "Shop Code": 1.65,
        "状态": 0.78,
        "近7天支付单": 0.88,
        "近7天支付GMV": 1.12,
        "较前7天": 0.82,
        "活跃/全部商品": 1.08,
        "数据时间": 2.18,
    }
    widths = [preferred.get(name) for name in header]
    if all(width is not None for width in widths) and len(widths) == count:
        return [float(width) for width in widths]
    return [10.1 / count] * count


def add_table(document: Document, header: list[str], rows: list[list[str]]) -> None:
    table = document.add_table(rows=1 + len(rows), cols=len(header))
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_borders(table)
    widths = column_widths(header, len(header))

    for col, text in enumerate(header):
        cell = table.rows[0].cells[col]
        cell.width = Cm(widths[col] * 2.54)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        set_cell_shading(cell, "1F4E79")
        set_cell_margins(cell)
        paragraph = cell.paragraphs[0]
        paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
        paragraph.paragraph_format.space_after = Pt(0)
        paragraph.paragraph_format.line_spacing = 1.0
        run = paragraph.add_run(text)
        set_run_fonts(run, BODY_FONT, 8)
        run.bold = True
        run.font.color.rgb = RGBColor(255, 255, 255)
    mark_header_row(table.rows[0])
    mark_row_cant_split(table.rows[0])

    for row_index, values in enumerate(rows, start=1):
        mark_row_cant_split(table.rows[row_index])
        for col in range(len(header)):
            value = values[col] if col < len(values) else ""
            cell = table.rows[row_index].cells[col]
            cell.width = Cm(widths[col] * 2.54)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            set_cell_shading(cell, "F4F7FA" if row_index % 2 == 0 else "FFFFFF")
            set_cell_margins(cell)
            paragraph = cell.paragraphs[0]
            paragraph.paragraph_format.space_after = Pt(0)
            paragraph.paragraph_format.line_spacing = 1.0
            paragraph.alignment = (
                WD_ALIGN_PARAGRAPH.RIGHT
                if col in {3, 4, 5, 6}
                else WD_ALIGN_PARAGRAPH.CENTER
                if col == 2
                else WD_ALIGN_PARAGRAPH.LEFT
            )
            font_name = CODE_FONT if header[col] == "Shop Code" else BODY_FONT
            run = paragraph.add_run(value)
            set_run_fonts(run, font_name, 7.8 if font_name == CODE_FONT else 8)
            if col == 2 and value == "已采集":
                run.font.color.rgb = GREEN
                run.bold = True
            elif col == 2 and "待接入" in value:
                run.font.color.rgb = AMBER
                run.bold = True
            elif col == 5:
                if value.startswith("-"):
                    run.font.color.rgb = RED
                elif value.startswith("+"):
                    run.font.color.rgb = GREEN
                elif value == "新增":
                    run.font.color.rgb = BLUE
    document.add_paragraph().paragraph_format.space_after = Pt(0)


def parse_markdown(markdown: str) -> list[tuple[str, object]]:
    lines = markdown.splitlines()
    blocks: list[tuple[str, object]] = []
    index = 0
    while index < len(lines):
        line = lines[index].rstrip()
        stripped = line.strip()
        if not stripped:
            index += 1
            continue
        if stripped.startswith("|") and stripped.endswith("|"):
            table_lines = []
            while index < len(lines):
                candidate = lines[index].strip()
                if not (candidate.startswith("|") and candidate.endswith("|")):
                    break
                table_lines.append(candidate)
                index += 1
            parsed = [split_table_row(row) for row in table_lines]
            if len(parsed) >= 2 and is_separator_row(parsed[1]):
                blocks.append(("table", {"header": parsed[0], "rows": parsed[2:]}))
            continue
        if stripped.startswith("# "):
            blocks.append(("title", clean_markdown(stripped[2:])))
        elif stripped.startswith("## "):
            blocks.append(("heading1", clean_markdown(stripped[3:])))
        elif stripped.startswith("### "):
            blocks.append(("heading2", clean_markdown(stripped[4:])))
        elif stripped.startswith("> "):
            blocks.append(("meta", clean_markdown(stripped[2:])))
        elif stripped.startswith("- "):
            blocks.append(("bullet", stripped[2:]))
        else:
            blocks.append(("paragraph", stripped))
        index += 1
    return blocks


def build_document(input_path: Path, output_path: Path) -> dict[str, object]:
    markdown = input_path.read_text(encoding="utf-8")
    blocks = parse_markdown(markdown)
    document = Document()
    raw_title = next(
        (value for kind, value in blocks if kind == "title"),
        "TikTok Shop 多店经营日报",
    )
    title = format_report_title(str(raw_title))
    configure_document(document, str(title))
    document.core_properties.title = str(title)
    document.core_properties.subject = "TikTok Shop 多店经营日报"
    document.core_properties.author = "TikTok Shop Data Platform"
    document.core_properties.keywords = "TikTok Shop, 多店日报, 经营分析"

    paragraph_count = 0
    table_count = 0
    for kind, value in blocks:
        if kind == "title":
            document.add_paragraph(str(value), style="Title")
            paragraph_count += 1
        elif kind == "heading1":
            document.add_paragraph(str(value), style="Heading 1")
            paragraph_count += 1
        elif kind == "heading2":
            document.add_paragraph(format_heading_2(str(value)), style="Heading 2")
            paragraph_count += 1
        elif kind == "meta":
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.space_after = Pt(8)
            add_inline_runs(paragraph, format_metadata(str(value)), size=8.6, color=GRAY)
            paragraph_count += 1
        elif kind == "bullet":
            paragraph = document.add_paragraph(style="List Bullet")
            add_inline_runs(paragraph, str(value), size=10.1)
            paragraph_count += 1
        elif kind == "table":
            payload = value
            add_table(document, payload["header"], payload["rows"])
            table_count += 1
        else:
            paragraph = document.add_paragraph()
            add_inline_runs(paragraph, str(value))
            paragraph_count += 1

    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = output_path.with_name(f".{output_path.name}.{os.getpid()}.tmp")
    try:
        document.save(temporary)
        os.replace(temporary, output_path)
    finally:
        if temporary.exists():
            temporary.unlink()
    return {
        "ok": True,
        "docxPath": str(output_path),
        "bytes": output_path.stat().st_size,
        "paragraphs": paragraph_count,
        "tables": table_count,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Render a multistore daily brief Markdown file as a styled DOCX.")
    parser.add_argument("--input", required=True, help="Source Markdown report")
    parser.add_argument("--output", required=True, help="Destination DOCX report")
    args = parser.parse_args()

    input_path = Path(args.input).expanduser().resolve()
    output_path = Path(args.output).expanduser().resolve()
    if input_path.suffix.lower() != ".md":
        raise ValueError("input must be a Markdown .md file")
    if output_path.suffix.lower() != ".docx":
        raise ValueError("output must be a Word .docx file")
    if not input_path.is_file():
        raise FileNotFoundError(f"input report missing: {input_path}")
    result = build_document(input_path, output_path)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
