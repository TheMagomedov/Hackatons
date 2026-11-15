"""Readable campaign graphics rendered locally from reviewed-draft text.

    Graphics are new drafts. They retain the originating post and revision and
    go through the same image moderation as any other outgoing image.
"""

from __future__ import annotations

import asyncio
import io
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from app.shared.errors import Conflict, InvalidInput
from app.shared.models import PostView

_STATIC = Path(__file__).resolve().parents[1] / "miniapp" / "static"
_EMOJI = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]")
_COLORS = {"background": "#173D43", "panel": "#20545B", "accent": "#9CD6DF", "text": "#F7FCFC"}


def _font(size: int, *, bold: bool = False):
    name = "brand-avenir-demi.ttf" if bold else "brand-avenir-regular.ttf"
    try:
        return ImageFont.truetype(str(_STATIC / name), size)
    except OSError as exc:
        raise InvalidInput("Шрифт для карточек не найден. Проверьте файлы интерфейса студии.") from exc


def _lines(draw, text: str, font, width: int) -> list[str]:
    result = []
    for paragraph in text.splitlines():
        if not paragraph.strip():
            result.append("")
            continue
        line = ""
        for word in paragraph.split():
            trial = (line + " " + word).strip()
            if draw.textlength(trial, font=font) <= width:
                line = trial
                continue
            if line:
                result.append(line)
                line = ""
            # Long links/identifiers cannot push neighbouring content outside.
            chunk = ""
            for character in word:
                if chunk and draw.textlength(chunk + character, font=font) > width:
                    result.append(chunk)
                    chunk = character
                else:
                    chunk += character
            line = chunk
        result.append(line)
    return result


def _fit(draw, text, box, *, maximum=48, minimum=24, bold=False, color=None):
    left, top, right, bottom = box
    for size in range(maximum, minimum - 1, -1):
        font = _font(size, bold=bold)
        lines = _lines(draw, text, font, right - left)
        ascent, descent = font.getmetrics()
        step = max(round(size * 1.38), ascent + descent + 2)
        heights = [step if line else round(step * .5) for line in lines]
        if sum(heights) <= bottom - top:
            cursor = top
            for line, height in zip(lines, heights, strict=True):
                if line:
                    draw.text((left, cursor), line, font=font,
                              fill=color or _COLORS['text'], anchor="lt")
                cursor += height
            return {"font_size": size, "lines": len(lines), "height": sum(heights)}
    raise InvalidInput("Для карточки слишком много текста. Сократите публикацию и создайте новую серию.")


def render_card(*, company: str, campaign: str, text: str, number: int = 1,
                total: int = 3, format: str = "carousel", demo: bool = False) -> bytes:
    """Render all supplied text, never truncate a number, promise or condition."""
    if format not in {'carousel', 'story'} or not 1 <= len(text.strip()) <= 900:
        raise InvalidInput("Карточке нужен текст поста и поддерживаемый формат.")
    width, height = (1080, 1920) if format == 'story' else (1080, 1350)
    canvas = Image.new("RGB", (width, height), _COLORS['background'])
    draw = ImageDraw.Draw(canvas)
    margin = 76
    # Geometric framing is intentionally unobtrusive and leaves the text clear.
    draw.rounded_rectangle((width - 310, -105, width + 180, 265), radius=95, outline="#34727A", width=3)
    draw.rounded_rectangle((-170, height - 230, 310, height + 180), radius=95, outline="#34727A", width=3)
    branded = 'салаватстекло' in company.casefold().replace(' ', '')
    logo = _STATIC / 'brand-logo-white.png'
    if branded and logo.is_file():
        with Image.open(logo) as source:
            mark = source.convert('RGBA')
            bounds = mark.getchannel('A').getbbox()
            if bounds:
                mark = mark.crop(bounds)
            mark.thumbnail((280, 105), Image.Resampling.LANCZOS)
            canvas.paste(mark, (margin, 62), mark)
    else:
        _fit(draw, company, (margin, 67, width - 280, 177), maximum=38, minimum=20, bold=True)
    badge = 'ДЕМО' if demo else ('ИСТОРИЯ' if format == 'story' else f'{number:02d} / {total:02d}')
    draw.rounded_rectangle((width - 235, 67, width - margin, 115), radius=23, fill='#2E626A')
    draw.text((width - 155, 91), badge, font=_font(22, bold=True), fill='#C9EBEF', anchor='mm')
    title_bottom = 395 if format == 'story' else 340
    _fit(draw, campaign, (margin, 220, width - margin, title_bottom), maximum=60, minimum=29, bold=True)
    draw.rounded_rectangle((margin, title_bottom + 30, margin + 108, title_bottom + 38),
                           radius=4, fill=_COLORS['accent'])
    body_top = title_bottom + 90
    body_bottom = height - 188
    draw.rounded_rectangle((margin - 20, body_top - 25, width - margin + 20, body_bottom + 25),
                           radius=30, fill=_COLORS['panel'])
    plain = _EMOJI.sub('', text).strip()
    if not plain:
        raise InvalidInput("Для карточки нужен содержательный текст.")
    _fit(draw, plain, (margin + 18, body_top + 12, width - margin - 18, body_bottom - 10),
         maximum=54 if format == 'story' else 43, minimum=22)
    draw.line((margin, height - 115, width - margin, height - 115), fill='#3B737A', width=2)
    _fit(draw, company, (margin, height - 82, width - margin, height - 30), maximum=23, minimum=17,
         color='#B9DADE')
    output = io.BytesIO()
    canvas.save(output, format='PNG', optimize=True)
    return output.getvalue()


async def render_campaign_cards(service, actor_id: int, campaign: dict, posts: list[PostView]) -> list[dict]:
    business_id = campaign['business_id']
    business = service._business(actor_id, business_id)
    job = service.repo.get_job(campaign['job_id'])

    def check_context():
        service._current_context(business, actor_id)
        current = service.repo.studio_job(service.settings.owner_id, actor_id, business_id, job.id,
                                          service.now(), device_id=job.studio_device_id)['job']
        if current['status'] != 'running':
            raise Conflict('Подготовка карточек остановлена. Уже сохранённые посты остаются в студии.')

    check_context()
    if not posts or len(posts) > 3:
        raise InvalidInput("Для серии карточек нужны готовые посты кампании.")
    for post in posts:
        if post.business_id != business_id or post.profile_version != business.profile_version:
            raise Conflict("Материалы кампании изменились. Проверьте актуальный профиль компании.")
    exported = []
    layouts = [(post, 'carousel', index + 1) for index, post in enumerate(posts)] + [(posts[0], 'story', 1)]
    for post, format, number in layouts:
        check_context()
        data = await asyncio.to_thread(
            render_card, company=business.name, campaign=campaign['name'], text=post.text,
            number=number, total=len(posts), format=format, demo=service.settings.mode == 'demo',
        )
        check_context()
        await asyncio.to_thread(service.safety.check_image, data, 'image/png')
        check_context()
        current = service.repo.get_post(post.id)
        if current.revision != post.revision:
            raise Conflict("Пост изменился во время сборки карточки. Проверьте его новую версию.")
        asset = service.files.write(business.id, f'campaign-{format}-{number}.png', data, 'image/png',
                                    service.now(), is_demo=service.settings.mode == 'demo')
        service.repo.studio_add_export_asset(service.settings.owner_id, actor_id, job.id,
                                             post.id, post.revision, asset, service.now())
        exported.append({'asset_id': asset.id, 'format': format, 'post_id': post.id,
                         'revision': post.revision, 'width': 1080,
                         'height': 1920 if format == 'story' else 1350})
    return exported
