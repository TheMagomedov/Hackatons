import pytest

from app.ai.post_style import style_generated_post
from app.shared.models import TextDraft
from tests.ai.test_provider import item as item
from tests.ai.test_provider import make_provider
from tests.ai.test_provider import profile as profile


def test_emoji_fallback_keeps_facts_and_media_prompt_unchanged():
    original = TextDraft(text='Стекло для перегородок.', image_brief='A glass partition',
                         used_source_ids=['source-1'], warnings=['Проверьте условия'])
    styled = style_generated_post(original, context='САЛАВАТСТЕКЛО')
    assert styled.text == '🏢 ' + original.text
    assert styled.image_brief == original.image_brief
    assert styled.used_source_ids == original.used_source_ids and styled.warnings == original.warnings


@pytest.mark.parametrize('preference', ['Без эмодзи', 'Не используй эмодзи', 'Убери смайлики', 'No emojis'])
def test_explicit_editorial_preferences_take_precedence(preference):
    original = TextDraft(text='Наш новый материал.', image_brief='A scene')
    assert style_generated_post(original, preferences=preference) == original


@pytest.mark.parametrize('text', ['💡 Наш новый материал.', 'Текст ' + 'x' * 894, '☕ Кофе'])
def test_existing_emoji_and_character_boundaries_do_not_rewrite_content(text):
    original = TextDraft(text=text, image_brief='A scene')
    assert style_generated_post(original) == original


async def test_ai_writing_uses_emojis_and_preserves_source_contract(profile, item):
    provider, calls = make_provider([{'text': 'В кофейне подают кашу и кофе.', 'image_brief': 'Coffee and porridge',
                                     'used_source_ids': ['source-1']}])
    try:
        result = await provider.write_post(profile, item)
    finally:
        await provider.close()
    assert result.text.startswith('☕ ')
    assert 'эмодзи' in calls[0]['messages'][0]['content']
    assert result.used_source_ids == ['source-1']


async def test_ai_revision_keeps_an_explicit_no_emoji_request(profile):
    provider, calls = make_provider([{'text': 'У нас есть каша и кофе.', 'image_brief': 'Coffee and porridge',
                                     'used_source_ids': ['source-1']}])
    try:
        result = await provider.revise_text(profile, '☕ У нас есть каша и кофе.', 'Убери эмодзи')
    finally:
        await provider.close()
    assert result.text == 'У нас есть каша и кофе.'
