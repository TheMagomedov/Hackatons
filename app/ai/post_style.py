"""Small, deterministic styling of generated posts before content moderation."""

import re

from app.shared.models import TextDraft

EMOJI_INSTRUCTION = (
    "По умолчанию добавь в готовый пост 1–3 уместных эмодзи: в начале смыслового блока "
    "или рядом с призывом к действию. Эмодзи помогают чтению, не заменяют слова и факты. "
    "Не используй длинные цепочки и не добавляй эмодзи в image_brief. "
    "Если пользователь или ограничения компании явно просят без эмодзи, соблюдай это. "
)

_EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF]")
_WITHOUT = re.compile(
    r"(?:без|никаких|убери(?:те)?|удали(?:те)?|исключи(?:те)?|не\s+(?:добавля\w*|использу\w*))"
    r"\s+(?:эмодзи|смайл\w*|emoji)|(?:no|without|remove|avoid)\s+emoji", re.I,
)


def style_generated_post(draft: TextDraft, *, context: str = "", preferences: str = "") -> TextDraft:
    """Ensure a light accent if a model omitted it, without cutting any content.

    Manual text never calls this function. Existing emoji and explicit style
    opt-outs are preserved. The original survives if a prefix would exceed the
    app's character budget or Telegram's UTF-16 caption budget.
    """
    if _EMOJI.search(draft.text) or _WITHOUT.search(preferences):
        return draft
    words = (context + " " + draft.text).casefold()
    emoji = "💡"
    if any(word in words for word in ("соболезнов", "погиб", "трагеди", "памяти")):
        emoji = "🕯️"
    elif any(word in words for word in ("кофе", "кофейн", "coffee")):
        emoji = "☕"
    elif any(word in words for word in ("стекл", "окон", "фасад", "архитект")):
        emoji = "🏢"
    elif any(word in words for word in ("цветы", "букет", "флорист")):
        emoji = "🌿"
    text = emoji + " " + draft.text
    if len(text) > 900 or len(text.encode("utf-16-le")) // 2 > 1024:
        return draft
    return draft.model_copy(update={"text": text})
