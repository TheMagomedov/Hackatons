import io

import pytest
from PIL import Image

from app.shared.errors import InvalidInput
from app.studio.cards import render_card


@pytest.mark.parametrize('format,dimensions', [('carousel', (1080, 1350)), ('story', (1080, 1920))])
def test_cards_are_real_pngs_with_full_cyrillic_copy(format, dimensions):
    text = ('🏢 Стеклянные перегородки для офиса. Обсудите условия поставки с менеджером.\n\n'
            'Материал должен сохранять все условия и числа: 2026, 1200 мм. ' * 6)[:900]
    data = render_card(company='САЛАВАТСТЕКЛО', campaign='Стекло в современных пространствах',
                       text=text, format=format)
    with Image.open(io.BytesIO(data)) as image:
        assert image.format == 'PNG' and image.size == dimensions
        image.verify()
    assert len(data) < 5 * 1024 * 1024


def test_generic_business_and_long_words_fit_without_external_assets():
    data = render_card(company='Мастерская у дома', campaign='Подробности о новой услуге',
                       text=('Оченьдлинноесловобезпробелов' * 12 + '\nУсловия уточняются.')[:900])
    assert data.startswith(b'\x89PNG\r\n\x1a\n')


def test_cards_do_not_accept_empty_or_unsupported_payloads():
    with pytest.raises(InvalidInput):
        render_card(company='Компания', campaign='Название', text='')
    with pytest.raises(InvalidInput):
        render_card(company='Компания', campaign='Название', text='Текст', format='html')
