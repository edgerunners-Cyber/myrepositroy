from __future__ import annotations

import argparse
import re
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


BODY_FONT = "Times New Roman"
EAST_ASIA_FONT = "Microsoft YaHei"
TABLE_FONT_SIZE = 8
TABLE_HEADER_FILL = "1F4E78"
TABLE_ALT_FILL = "F2F6FA"
TABLE_BORDER = "D9D9D9"
TABLE_TEXT = RGBColor(0, 0, 0)
TABLE_HEADER_TEXT = RGBColor(255, 255, 255)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    return parser.parse_args()


def set_run_font(run, size: float | None = None, bold: bool | None = None) -> None:
    run.font.name = BODY_FONT
    run._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), EAST_ASIA_FONT)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold


def configure_styles(document: Document) -> None:
    styles = document.styles
    for style_name in (
        "Normal",
        "Title",
        "Heading 1",
        "Heading 2",
        "List Bullet",
        "List Number",
        "Quote",
    ):
        style = styles[style_name]
        style.font.name = BODY_FONT
        style._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), EAST_ASIA_FONT)
        style.font.color.rgb = RGBColor(0, 0, 0)

    normal = styles["Normal"]
    normal.font.size = Pt(12)
    normal.paragraph_format.line_spacing = 1.1
    normal.paragraph_format.space_before = Pt(0)
    normal.paragraph_format.space_after = Pt(6)

    title = styles["Title"]
    title.font.size = Pt(18)
    title.font.bold = True
    title.paragraph_format.space_before = Pt(0)
    title.paragraph_format.space_after = Pt(10)
    for border in title.element.xpath("./w:pPr/w:pBdr/w:bottom"):
        border.set(qn("w:val"), "nil")

    heading1 = styles["Heading 1"]
    heading1.font.size = Pt(15)
    heading1.font.bold = True
    heading1.paragraph_format.space_before = Pt(12)
    heading1.paragraph_format.space_after = Pt(6)
    heading1.paragraph_format.keep_with_next = True

    heading2 = styles["Heading 2"]
    heading2.font.size = Pt(13)
    heading2.font.bold = True
    heading2.paragraph_format.space_before = Pt(10)
    heading2.paragraph_format.space_after = Pt(4)
    heading2.paragraph_format.keep_with_next = True

    for style_name in ("List Bullet", "List Number"):
        style = styles[style_name]
        style.font.size = Pt(12)
        style.paragraph_format.line_spacing = 1.1
        style.paragraph_format.space_before = Pt(0)
        style.paragraph_format.space_after = Pt(5)

    quote = styles["Quote"]
    quote.font.size = Pt(10.5)
    quote.font.italic = True
    quote.paragraph_format.left_indent = Inches(0.18)
    quote.paragraph_format.line_spacing = 1.1
    quote.paragraph_format.space_before = Pt(0)
    quote.paragraph_format.space_after = Pt(8)


def set_cell_shading(cell, fill: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shading = tc_pr.find(qn("w:shd"))
    if shading is None:
        shading = OxmlElement("w:shd")
        tc_pr.append(shading)
    shading.set(qn("w:fill"), fill)


def set_cell_margins(table, top=55, start=70, bottom=55, end=70) -> None:
    tbl_pr = table._tbl.tblPr
    margins = tbl_pr.first_child_found_in("w:tblCellMar")
    if margins is None:
        margins = OxmlElement("w:tblCellMar")
        tbl_pr.append(margins)
    for edge, width in (
        ("top", top),
        ("start", start),
        ("bottom", bottom),
        ("end", end),
    ):
        node = margins.find(qn(f"w:{edge}"))
        if node is None:
            node = OxmlElement(f"w:{edge}")
            margins.append(node)
        node.set(qn("w:w"), str(width))
        node.set(qn("w:type"), "dxa")


def set_table_borders(table) -> None:
    tbl_pr = table._tbl.tblPr
    borders = tbl_pr.first_child_found_in("w:tblBorders")
    if borders is None:
        borders = OxmlElement("w:tblBorders")
        tbl_pr.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        node = borders.find(qn(f"w:{edge}"))
        if node is None:
            node = OxmlElement(f"w:{edge}")
            borders.append(node)
        node.set(qn("w:val"), "single")
        node.set(qn("w:sz"), "4")
        node.set(qn("w:space"), "0")
        node.set(qn("w:color"), TABLE_BORDER)


def keep_row_together(row) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    cant_split = OxmlElement("w:cantSplit")
    tr_pr.append(cant_split)


def mark_header_row(row) -> None:
    keep_row_together(row)
    tr_pr = row._tr.get_or_add_trPr()
    tbl_header = OxmlElement("w:tblHeader")
    tr_pr.append(tbl_header)


def add_inline_runs(
    paragraph,
    text: str,
    *,
    size: float | None = None,
    color: RGBColor | None = None,
    header: bool = False,
) -> None:
    parts = re.split(r"(\*\*.*?\*\*|`[^`]*`)", text)
    for part in parts:
        if not part:
            continue
        bold = part.startswith("**") and part.endswith("**")
        code = part.startswith("`") and part.endswith("`")
        content = part[2:-2] if bold else part[1:-1] if code else part
        run = paragraph.add_run(content)
        set_run_font(run, size=size, bold=header or bold)
        if color is not None:
            run.font.color.rgb = color


def is_numeric_cell(value: str) -> bool:
    text = value.strip().replace("`", "")
    if text in {"—", "-"}:
        return True
    return bool(
        re.fullmatch(
            r"[-+]?\d[\d,.]*(?:%| SGD| USD| 个百分点)?",
            text,
        )
    )


def column_weight(header: str) -> float:
    name = header.strip()
    if name in {"排名", "状态", "占比", "变化", "订单数", "订单行"}:
        return 0.75
    if name in {"创建订单", "支付订单", "支付总额", "商品小计", "平台折扣", "卖家折扣", "税费"}:
        return 0.9
    if "SKU" in name or "商品名称" in name or " Seller SKU" in name:
        return 1.45
    if name in {"待处理事项"}:
        return 1.8
    if name in {"仓库服务商", "仓库", "日期"}:
        return 0.85
    return 1.0


def add_table(document: Document, headers: list[str], rows: list[list[str]]) -> None:
    table = document.add_table(rows=1, cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_borders(table)
    set_cell_margins(table)

    weights = [column_weight(header) for header in headers]
    total_weight = sum(weights)
    usable_width = 6.5
    widths = [Inches(usable_width * weight / total_weight) for weight in weights]
    for index, width in enumerate(widths):
        table.columns[index].width = width

    header_row = table.rows[0]
    mark_header_row(header_row)
    for index, header in enumerate(headers):
        cell = header_row.cells[index]
        cell.width = widths[index]
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        set_cell_shading(cell, TABLE_HEADER_FILL)
        paragraph = cell.paragraphs[0]
        paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
        paragraph.paragraph_format.space_before = Pt(0)
        paragraph.paragraph_format.space_after = Pt(0)
        paragraph.paragraph_format.line_spacing = 1.0
        add_inline_runs(
            paragraph,
            header,
            size=TABLE_FONT_SIZE,
            color=TABLE_HEADER_TEXT,
            header=True,
        )

    for row_index, values in enumerate(rows, start=1):
        row = table.add_row()
        keep_row_together(row)
        for column_index, value in enumerate(values):
            cell = row.cells[column_index]
            cell.width = widths[column_index]
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if row_index % 2 == 0:
                set_cell_shading(cell, TABLE_ALT_FILL)
            paragraph = cell.paragraphs[0]
            paragraph.alignment = (
                WD_ALIGN_PARAGRAPH.RIGHT
                if is_numeric_cell(value)
                else WD_ALIGN_PARAGRAPH.LEFT
            )
            paragraph.paragraph_format.space_before = Pt(0)
            paragraph.paragraph_format.space_after = Pt(0)
            paragraph.paragraph_format.line_spacing = 1.0
            add_inline_runs(
                paragraph,
                value,
                size=TABLE_FONT_SIZE,
                color=TABLE_TEXT,
            )

    spacer = document.add_paragraph()
    spacer.paragraph_format.space_before = Pt(0)
    spacer.paragraph_format.space_after = Pt(0)
    spacer.paragraph_format.line_spacing = 1.0
    spacer.add_run().font.size = Pt(2)


def split_table_row(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def is_table_separator(line: str) -> bool:
    cells = split_table_row(line)
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells)


def add_page_field(paragraph) -> None:
    run = paragraph.add_run()
    set_run_font(run, size=9)
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instruction = OxmlElement("w:instrText")
    instruction.set(qn("xml:space"), "preserve")
    instruction.text = " PAGE "
    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    placeholder = OxmlElement("w:t")
    placeholder.text = "1"
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    run._r.extend([begin, instruction, separate, placeholder, end])


def configure_footer(section, title: str) -> None:
    footer = section.footer
    paragraph = footer.paragraphs[0]
    paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
    label_run = paragraph.add_run(title)
    set_run_font(label_run, size=9)
    tab_run = paragraph.add_run()
    set_run_font(tab_run, size=9)
    tab = OxmlElement("w:ptab")
    tab.set(qn("w:alignment"), "right")
    tab.set(qn("w:relativeTo"), "margin")
    tab.set(qn("w:leader"), "none")
    tab_run._r.append(tab)
    page_prefix = paragraph.add_run("第 ")
    set_run_font(page_prefix, size=9)
    add_page_field(paragraph)
    page_suffix = paragraph.add_run(" 页")
    set_run_font(page_suffix, size=9)


def build_document(markdown_path: Path, output_path: Path) -> None:
    lines = markdown_path.read_text(encoding="utf-8-sig").splitlines()
    document = Document()
    section = document.sections[0]
    section.start_type = WD_SECTION.NEW_PAGE
    section.page_width = Inches(8.5)
    section.page_height = Inches(11)
    section.top_margin = Inches(1)
    section.bottom_margin = Inches(1)
    section.left_margin = Inches(1)
    section.right_margin = Inches(1)
    configure_styles(document)

    title = next(
        (line[2:].strip() for line in lines if line.startswith("# ")),
        "SG 单店经营日报",
    )
    document.core_properties.title = title
    document.core_properties.subject = "SG 单店经营日报与经营分析"
    document.core_properties.author = "Codex"
    document.core_properties.last_modified_by = "Codex"
    configure_footer(section, title)

    index = 0
    while index < len(lines):
        line = lines[index].rstrip()
        if not line.strip():
            index += 1
            continue

        if line.startswith("| ") and index + 1 < len(lines) and is_table_separator(lines[index + 1]):
            headers = split_table_row(line)
            index += 2
            rows: list[list[str]] = []
            while index < len(lines) and lines[index].strip().startswith("|"):
                rows.append(split_table_row(lines[index]))
                index += 1
            add_table(document, headers, rows)
            continue

        if line.startswith("### "):
            document.add_paragraph(line[4:].strip(), style="Heading 2")
        elif line.startswith("## "):
            document.add_paragraph(line[3:].strip(), style="Heading 1")
        elif line.startswith("# "):
            document.add_paragraph(line[2:].strip(), style="Title")
        elif line.startswith("> "):
            paragraph = document.add_paragraph(style="Quote")
            add_inline_runs(paragraph, line[2:].strip(), size=10.5)
        elif line.startswith("- "):
            paragraph = document.add_paragraph(style="List Bullet")
            add_inline_runs(paragraph, line[2:].strip())
        elif re.match(r"^\d+\.\s+", line):
            paragraph = document.add_paragraph(style="List Number")
            content = re.sub(r"^\d+\.\s+", "", line, count=1)
            add_inline_runs(paragraph, content)
        else:
            paragraph = document.add_paragraph()
            add_inline_runs(paragraph, line.strip())
        index += 1

    output_path.parent.mkdir(parents=True, exist_ok=True)
    document.save(output_path)


def main() -> None:
    args = parse_args()
    build_document(Path(args.input), Path(args.output))


if __name__ == "__main__":
    main()
