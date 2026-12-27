"""Compatibility of published Markdown produced from earlier HTML guides."""

from legacy_markup import to_markdown


def test_block_and_inline_markers_preserve_nesting_and_aliases():
    source = (
        "<h1>Шапка</h1><h6>Строка</h6>"
        "<section>Текст <strong>жирный <i>курсив</i></strong> <b>ярко</b> "
        "<em>мягко</em> <s>было</s> <del>нет</del></section>"
        "<div>Конец<br/>строки</div><blockquote>Сноска</blockquote>"
    )
    assert to_markdown(source) == (
        "# Шапка\n\n###### Строка\n\n"
        "Текст **жирный *курсив*** **ярко** *мягко* ~~было~~ ~~нет~~\n\n"
        "Конец  \nстроки\n\n> Сноска"
    )


def test_ordered_list_resumes_after_nested_bullets():
    source = (
        "<ol><li>Первый<ul><li>Второй уровень</li><li>Третий пункт</li></ul></li>"
        "<li>Следующий</li></ol><li>Лишний</li>"
    )
    assert to_markdown(source) == (
        "1. Первый\n\n  - Второй уровень\n\n  - Третий пункт\n\n2. Следующий\n\n- Лишний"
    )


def test_skipped_containers_suppress_inner_markup_until_outer_close():
    source = (
        "<p>До<iframe><object>ТЕКСТ</object><b>внутри</b></iframe>после"
        "<script>тест</script><style>body{}</style></p>"
    )
    assert to_markdown(source) == "Допосле"


def test_first_row_separator_resets_for_each_table():
    source = (
        "<table><tr><th>A|B</th><th>C</th></tr>"
        "<tr><td>А\nБ</td><td><strong>В</strong></td></tr></table>"
        "<table><tr><td>Позже</td></tr></table>"
    )
    assert to_markdown(source) == (
        "| A\\\\|B | C | \n| --- | --- |\n| А Б | **В** | \n| Позже | \n| --- |"
    )


def test_pre_preserves_code_and_restores_inline_escaping():
    source = (
        "<p><code>a_b</code></p><pre><code>a_b [x]\n  y&amp;z</code></pre><p><code>z_e</code></p>"
    )
    assert to_markdown(source) == "`a\\_b`\n\n```\na_b [x]\n  y&z\n```\n\n`z\\_e`"


def test_nested_link_without_target_keeps_outer_target_and_image_escaping():
    source = (
        '<p><a href="/abc x)">Текст <a href="missing">без ссылки</a></a> '
        '<img src="/a b).png" alt="Фото [1]"></p>'
    )
    assert to_markdown(source) == (r"[Текст без ссылки](/abc%20x\)) ![Фото \[1\]](/a%20b\).png)")


def test_mixed_markdown_keeps_tags_and_breaks_inside_code():
    source = "<p>**Текст**<br/>`<br>`</p>\n```html\n<p>Код<br/></p>\n```\nПродолжение<br>тут"
    assert to_markdown(source) == (
        "<p>**Текст**  \n`<br>`</p>\n```html\n<p>Код<br/></p>\n```\nПродолжение  \nтут"
    )
