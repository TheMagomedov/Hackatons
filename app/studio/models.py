"""Small bounded public contracts for the studio workspace."""

import ipaddress
from typing import Literal
from urllib.parse import urlsplit

from pydantic import AwareDatetime, Field, field_validator, model_validator

from app.shared.models import Contract


def clean(value: str) -> str:
    value = value.strip()
    value.encode('utf-8')
    if not value or any(ord(c) < 32 and c not in '\n\r\t' for c in value):
        raise ValueError('Текст пуст или содержит управляющие символы.')
    return value


class CaptureInput(Contract):
    title: str = Field(min_length=1, max_length=200)
    url: str = Field(default='', max_length=2048)
    text: str = Field(min_length=1, max_length=16000)
    purpose: Literal['own', 'idea', 'competitor'] = 'idea'
    captured_at: AwareDatetime | None = None
    request_id: str = Field(min_length=1, max_length=100)

    @field_validator('title', 'text', 'request_id')
    @classmethod
    def text_valid(cls, value):
        return clean(value)

    @field_validator('url')
    @classmethod
    def url_valid(cls, value):
        if not value.strip():
            return ''
        value = clean(value)
        parsed = urlsplit(value)
        host = (parsed.hostname or '').lower().rstrip('.')
        if (parsed.scheme not in {'http', 'https'} or not host or parsed.username or parsed.password
                or parsed.port not in {None, 80, 443} or '%' in host
                or host in {'localhost', 'localhost.localdomain'}
                or host.endswith(('.localhost', '.local', '.internal'))
                or any(c.isspace() for c in value)):
            raise ValueError('Нужна публичная HTTP(S)-ссылка без пароля.')
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            address = None
        if address is not None and (not address.is_global or address.is_multicast or address.is_reserved):
            raise ValueError('Локальные адреса не принимаются.')
        return parsed._replace(fragment='').geturl()

    @model_validator(mode='after')
    def competitor_needs_url(self):
        if self.purpose == 'competitor' and not self.url:
            raise ValueError('Для материала конкурента укажите исходную публичную ссылку.')
        return self


class PrepareInput(Contract):
    material_id: str = Field(min_length=1, max_length=100)
    brief: str = Field(min_length=1, max_length=2000)
    request_id: str = Field(min_length=1, max_length=100)

    @field_validator('material_id', 'brief', 'request_id')
    @classmethod
    def text_valid(cls, value):
        return clean(value)


class CampaignInput(Contract):
    name: str = Field(min_length=1, max_length=120)
    brief: str = Field(min_length=1, max_length=2000)
    material_ids: list[str] = Field(min_length=1, max_length=5)
    request_id: str = Field(min_length=1, max_length=100)

    @field_validator('name', 'brief', 'request_id')
    @classmethod
    def text_valid(cls, value):
        return clean(value)

    @field_validator('material_ids')
    @classmethod
    def ids_valid(cls, value):
        if len(set(value)) != len(value) or any(not x or len(x) > 100 for x in value):
            raise ValueError('Выберите разные материалы.')
        return value


class ArchiveInput(Contract):
    archived: bool = Field(strict=True)


class PairInput(Contract):
    device_name: str = Field(min_length=1, max_length=80)

    @field_validator('device_name')
    @classmethod
    def text_valid(cls, value):
        return clean(value)


class PollInput(Contract):
    poll_secret: str = Field(pattern=r'^[A-Za-z0-9_-]{43}$')


class ApprovePairing(Contract):
    code: str = Field(min_length=8, max_length=20)


class PassportInput(Contract):
    revision: int = Field(strict=True, ge=1)


class ReviewInput(PassportInput):
    status: Literal['unreviewed', 'confirmed', 'needs_changes', 'not_applicable']
    comment: str = Field(default='', max_length=500)
    evidence_id: str | None = Field(default=None, min_length=1, max_length=100)
