"""Studio administration, authenticated by the existing Telegram/VK Mini App guard."""

import shutil
from datetime import timedelta
from typing import Literal

from aiohttp import web
from pydantic import Field

from app.safety.client import HTTPModeration
from app.shared.errors import InvalidInput
from app.shared.models import Contract
from app.storage.admin import COUNT_FIELDS


class InviteInput(Contract):
    role: Literal['operator', 'reviewer']
    hours: int = Field(default=24, strict=True, ge=1, le=720)
    max_uses: int = Field(default=1, strict=True, ge=1, le=100)
    business_id: str | None = Field(default=None, min_length=1, max_length=100)


class MemberInput(Contract):
    role: Literal['operator', 'reviewer', 'none']


def _filters(request, *, jobs=False):
    allowed = {'business_id', 'limit'} | ({'status'} if jobs else set())
    if set(request.query) - allowed or any(len(request.query.getall(key)) != 1 for key in request.query):
        raise InvalidInput('Неизвестные или повторяющиеся параметры списка.')
    raw_limit = request.query.get('limit', '50')
    if not raw_limit.isascii() or not raw_limit.isdigit() or not 1 <= int(raw_limit) <= 100:
        raise InvalidInput('Размер списка должен быть от 1 до 100.')
    business = request.query.get('business_id')
    if business is not None and not 1 <= len(business) <= 100:
        raise InvalidInput('Выберите компанию из списка.')
    result = {'business_id': business, 'limit': int(raw_limit)}
    if jobs:
        result['status'] = request.query.get('status')
    return result


def register(app, context, json_body):
    def administrator(request):
        service, actor = context(request)
        service.require_admin(actor)
        return service, actor

    async def overview(request):
        service, actor = administrator(request)
        now = service.now()
        companies = service.repo.admin_companies(service.settings.owner_id, now)
        capabilities = service.capabilities(actor)
        counts = {field: sum(company[field] for company in companies) for field in COUNT_FIELDS}
        counts.update(companies=len(companies), active_companies=sum(not b['archived'] for b in companies),
                      archived_companies=sum(b['archived'] for b in companies))
        return web.json_response({
            'generated_at': now.isoformat(), 'runtime_mode': service.settings.mode,
            'counts': counts, 'usage': service.ai_usage(actor), 'companies': companies,
            'integrations': {
                'telegram': bool(service.settings.telegram_bot_token), 'vk': bool(getattr(service, 'vk', None)),
                'text': capabilities['text_generation'], 'images': capabilities['image_generation'],
                'moderation': isinstance(service.safety, HTTPModeration),
                'knowledge': service.knowledge is not None, 'video': shutil.which('ffmpeg') is not None,
                'external_access_checked': False,
            },
        })

    async def team(request):
        service, actor = administrator(request)
        return web.json_response(service.repo.admin_team(service.settings.owner_id))

    async def invite(request):
        service, actor = administrator(request)
        body = InviteInput.model_validate(await json_body(request))
        if body.business_id is not None:
            company = service.get_business(actor, body.business_id)
            if company.archived:
                raise InvalidInput('Сначала восстановите компанию из архива.')
        now = service.now()
        service.require_admin(actor)
        result = service.repo.create_access_invite(service.settings.owner_id, body.role, body.max_uses,
                                                   now + timedelta(hours=body.hours), now,
                                                   business_id=body.business_id, actor_id=actor)
        # The existing ACL persists only a hash. This response is the only place with the launch secret.
        return web.json_response({
            'id': result['id'], 'role': result['role'], 'expires_at': result['expires_at'],
            'max_uses': result['max_uses'], 'start_parameter': 'join_' + result['token'],
            'business_id': body.business_id,
        }, status=201)

    async def member(request):
        service, actor = administrator(request)
        value = request.match_info['actor_id']
        if not value.isascii() or not value.isdigit() or not 1 <= int(value) <= 2**63 - 1:
            raise InvalidInput('Некорректный идентификатор участника.')
        body = MemberInput.model_validate(await json_body(request))
        member_id = int(value)
        service.require_admin(actor)
        service.repo.admin_set_member_role(service.settings.owner_id, member_id, body.role,
                                          service.now(), performed_by=actor)
        return web.json_response({'saved': True, 'actor_id': member_id, 'role': body.role})

    async def jobs(request):
        service, actor = administrator(request)
        return web.json_response(service.repo.admin_jobs(service.settings.owner_id, **_filters(request, jobs=True)))

    async def audit(request):
        service, actor = administrator(request)
        return web.json_response(service.repo.admin_audit(service.settings.owner_id, **_filters(request)))

    app.add_routes([
        web.get('/mini/api/admin/overview', overview),
        web.get('/mini/api/admin/team', team),
        web.post('/mini/api/admin/team/invite', invite),
        web.post('/mini/api/admin/team/{actor_id}', member),
        web.get('/mini/api/admin/jobs', jobs),
        web.get('/mini/api/admin/audit', audit),
    ])
