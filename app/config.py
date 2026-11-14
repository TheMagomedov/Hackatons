"""Explicit configuration. Offline demo is the safe default."""

import os
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dotenv import load_dotenv
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from app.shared.errors import InvalidInput


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    mode: Literal["demo", "live"] = "demo"
    data_dir: Path = Path("var")
    owner_id: int = Field(default=1, gt=0)
    admin_telegram_ids: tuple[int, ...] = ()
    timezone: str = "Europe/Moscow"
    telegram_bot_token: SecretStr | None = None
    vk_group_id: int | None = Field(default=None, gt=0)
    vk_group_token: SecretStr | None = None
    ai_factory: str | None = None
    image_factory: str | None = None
    report_factory: str | None = None
    bot_factory: str | None = None
    mini_app_url: str | None = None
    mini_app_port: int = Field(default=8766, ge=1024, le=65535)
    mini_app_host: Literal["127.0.0.1", "0.0.0.0"] = "127.0.0.1"
    provider_timeout_seconds: float = Field(default=120, gt=0, le=600)
    max_upload_bytes: int = Field(default=10_000_000, gt=0, le=20_000_000)
    max_posts_per_job: int = Field(default=3, ge=1, le=5)
    max_pending_jobs: int = Field(default=5, ge=1, le=50)
    max_generation_jobs_per_day: int = Field(default=10, ge=1, le=100)
    max_publish_lateness_seconds: int = Field(default=900, ge=0, le=86400)
    max_ai_operations_per_day: int = Field(default=100, ge=1, le=10000)
    max_concurrent_ai_operations: int = Field(default=2, ge=1, le=10)
    max_sources_per_business: int = Field(default=10, ge=1, le=10)
    max_source_bytes_total: int = Field(default=20_000_000, ge=1024, le=100_000_000)
    ai_cache_ttl_seconds: int = Field(default=900, ge=0, le=86400)
    local_text_fallback_model: str = Field(default="", max_length=128)
    rag_embeddings_dir: str = Field(default='', max_length=1024)

    @field_validator("admin_telegram_ids", mode="before")
    @classmethod
    def validate_admin_ids(cls, value):
        if isinstance(value, str):
            if not value.strip():
                return ()
            if len(value) > 1024:
                raise ValueError("ADMIN_TELEGRAM_IDS must contain at most 20 positive Telegram IDs")
            parts = [part.strip() for part in value.split(',')]
            if any(not part.isascii() or not part.isdigit() or len(part) > 19 for part in parts):
                raise ValueError("ADMIN_TELEGRAM_IDS must contain comma-separated positive integer IDs")
            value = tuple(int(part) for part in parts)
        if not isinstance(value, (tuple, list)) or any(
            type(actor) is not int or not 1 <= actor <= 2**63 - 1 for actor in value
        ):
            raise ValueError("Admin Telegram IDs must be positive integers")
        result = tuple(dict.fromkeys(value))
        if len(result) > 20:
            raise ValueError("At most 20 additional administrators may be configured")
        return result

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError("Unknown IANA timezone") from exc
        return value

    @model_validator(mode="after")
    def live_credentials(self) -> "Settings":
        if self.vk_group_id is not None or self.vk_group_token is not None:
            if (self.mode != "live" or not self.vk_group_id or not self.mini_app_url
                    or not self.vk_group_token or not self.vk_group_token.get_secret_value().strip()):
                raise InvalidInput("Для ВК нужны live-режим, VK_GROUP_ID, VK_GROUP_TOKEN и MINI_APP_URL.")
        if self.mini_app_url:
            try:
                url = urlsplit(self.mini_app_url)
                funnel_host = bool(
                    url.hostname and url.hostname.endswith(".ts.net") and url.hostname != ".ts.net"
                )
                allowed_port = url.port in (None, 443) or (url.port == 8443 and funnel_host)
                valid = (
                    url.scheme == "https" and url.hostname and url.path == "/mini/"
                    and allowed_port and url.username is None and url.password is None
                    and not url.query and not url.fragment
                    and not any(char.isspace() for char in self.mini_app_url)
                )
            except ValueError:
                valid = False
            if not valid or self.mode != "live" or not self.bot_factory:
                raise InvalidInput("MINI_APP_URL должен быть HTTPS-адресом с путём /mini/ в live-режиме с ботом.")
        if self.mode == "live":
            if "owner_id" not in self.model_fields_set:
                # A domain error avoids embedding the input mapping (and token)
                # in a Pydantic validation error printed by an API caller.
                raise InvalidInput("Укажите OWNER_TELEGRAM_ID явно для live-режима.")
            if not self.telegram_bot_token or not self.telegram_bot_token.get_secret_value().strip():
                raise ValueError("TELEGRAM_BOT_TOKEN is required in live mode")
            if not self.ai_factory or not self.image_factory:
                raise ValueError("AI_PROVIDER_FACTORY and IMAGE_PROVIDER_FACTORY are required in live mode")
        return self

    @classmethod
    def from_env(cls, env_file: str | Path = ".env") -> "Settings":
        load_dotenv(env_file, override=False)
        names = {
            "APP_MODE": "mode",
            "DATA_DIR": "data_dir",
            "OWNER_TELEGRAM_ID": "owner_id",
            "ADMIN_TELEGRAM_IDS": "admin_telegram_ids",
            "APP_TIMEZONE": "timezone",
            "TELEGRAM_BOT_TOKEN": "telegram_bot_token",
            "VK_GROUP_ID": "vk_group_id",
            "VK_GROUP_TOKEN": "vk_group_token",
            "AI_PROVIDER_FACTORY": "ai_factory",
            "IMAGE_PROVIDER_FACTORY": "image_factory",
            "REPORT_PROVIDER_FACTORY": "report_factory",
            "BOT_FACTORY": "bot_factory",
            "MINI_APP_URL": "mini_app_url",
            "MINI_APP_PORT": "mini_app_port",
            "MINI_APP_HOST": "mini_app_host",
            "PROVIDER_TIMEOUT_SECONDS": "provider_timeout_seconds",
            "MAX_UPLOAD_BYTES": "max_upload_bytes",
            "MAX_POSTS_PER_JOB": "max_posts_per_job",
            "MAX_PENDING_JOBS": "max_pending_jobs",
            "MAX_GENERATION_JOBS_PER_DAY": "max_generation_jobs_per_day",
            "MAX_PUBLISH_LATENESS_SECONDS": "max_publish_lateness_seconds",
            "MAX_AI_OPERATIONS_PER_DAY": "max_ai_operations_per_day",
            "MAX_CONCURRENT_AI_OPERATIONS": "max_concurrent_ai_operations",
            "MAX_SOURCES_PER_BUSINESS": "max_sources_per_business",
            "MAX_SOURCE_BYTES_TOTAL": "max_source_bytes_total",
            "AI_CACHE_TTL_SECONDS": "ai_cache_ttl_seconds",
            "LOCAL_TEXT_FALLBACK_MODEL": "local_text_fallback_model",
            "RAG_EMBEDDINGS_DIR": "rag_embeddings_dir",
        }
        return cls(
            **{field: os.environ[key] for key, field in names.items() if os.environ.get(key, "").strip()}
        )
