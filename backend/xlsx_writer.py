"""Common XLSX writer for contact and accounting exports."""


def generate_xlsx(sheets: dict[str, list], *, widths=None) -> bytes:
    """Trusted sheet titles. All strings are inline text, never formulas."""
    import zipfile, io, xml.sax.saxutils

    def _col_letter(idx: int) -> str:
        res = ""
        while idx > 0:
            idx, rem = divmod(idx - 1, 26)
            res = chr(ord("A") + rem) + res
        return res
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        content_types = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
            '<Default Extension="xml" ContentType="application/xml"/>',
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        ]
        for i in range(1, len(sheets) + 1):
            content_types.append(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
        content_types.append("</Types>")
        z.writestr("[Content_Types].xml", "".join(content_types))

        z.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )

        wb_rels = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">']
        for i in range(1, len(sheets) + 1):
            wb_rels.append(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>')
        wb_rels.append("</Relationships>")
        z.writestr("xl/_rels/workbook.xml.rels", "".join(wb_rels))

        wb = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
        ]
        for i, name in enumerate(sheets.keys(), start=1):
            wb.append(f'<sheet name="{xml.sax.saxutils.escape(name)}" sheetId="{i}" r:id="rId{i}"/>')
        wb.append("</sheets></workbook>")
        z.writestr("xl/workbook.xml", "".join(wb))

        for i, rows in enumerate(sheets.values(), start=1):
            s = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">']
            if widths:
                s.append("<cols>")
                for index, width in enumerate(widths, start=1):
                    s.append(f'<col min="{index}" max="{index}" width="{width}" customWidth="1"/>')
                s.append("</cols>")
            s.append("<sheetData>")
            for r_idx, row in enumerate(rows, start=1):
                s.append(f'<row r="{r_idx}">')
                for c_idx, val in enumerate(row, start=1):
                    ref = f"{_col_letter(c_idx)}{r_idx}"
                    if isinstance(val, (int, float)):
                        s.append(f'<c r="{ref}"><v>{val}</v></c>')
                    else:
                        safe = "".join(character for character in str(val)
                            if ord(character) in (9, 10, 13) or 0x20 <= ord(character) <= 0xD7FF
                            or 0xE000 <= ord(character) <= 0xFFFD or 0x10000 <= ord(character) <= 0x10FFFF)
                        esc = xml.sax.saxutils.escape(safe)
                        s.append(f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{esc}</t></is></c>')
                s.append("</row>")
            s.append("</sheetData></worksheet>")
            z.writestr(f"xl/worksheets/sheet{i}.xml", "".join(s))

    return buf.getvalue()
