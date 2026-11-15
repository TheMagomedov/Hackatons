"""Small authenticated Mini App routes and separately scoped extension routes."""

import functools
import hashlib
import logging
import time
from collections import deque

from aiohttp import web
from pydantic import ValidationError

from app.shared.errors import (
    AppError,
    Conflict,
    Forbidden,
    InvalidInput,
    NotFound,
    ProviderUnavailable,
    RateLimited,
    SafetyBlocked,
    SafetyUnavailable,
)
from app.studio import service as workspace
from app.studio.models import ApprovePairing, ArchiveInput, PairInput, PassportInput, PollInput, ReviewInput

log = logging.getLogger(__name__)


def register(app, service, context, json_body):
    """The host's existing Telegram/VK guard protects /mini/api/studio/* first."""
    buckets = {}

    def throttle(request, action, maximum, *, actor=None):
        now = time.monotonic()
        peer = str(actor) if actor is not None else request.remote or 'unknown'
        key = action + ':' + hashlib.sha256(peer.encode()).hexdigest()[:32]
        for old in list(buckets):
            if not buckets[old] or now - buckets[old][-1] >= 60:
                del buckets[old]
        if key not in buckets and len(buckets) >= 512:
            raise RateLimited('Сервис подключения занят. Повторите через минуту.')
        queue = buckets.setdefault(key, deque())
        while queue and now - queue[0] >= 60:
            queue.popleft()
        if len(queue) >= maximum:
            raise RateLimited('Слишком много запросов. Подождите минуту.')
        queue.append(now)

    def endpoint(handler):
        @functools.wraps(handler)
        async def wrapped(request):
            try:
                if service is None:
                    raise NotFound('Рабочий API недоступен в демонстрационном режиме.')
                return await handler(request)
            except (ValueError, ValidationError, TypeError):
                return web.json_response({'error': 'Проверьте поля запроса и допустимую длину текста.',
                                          'code': 'invalid_input'}, status=400)
            except AppError as error:
                status = {Forbidden: 403, NotFound: 404, Conflict: 409, ProviderUnavailable: 502,
                          RateLimited: 429, SafetyBlocked: 422, SafetyUnavailable: 503}.get(type(error), 400)
                return web.json_response({'error': str(error)[:1000], 'code': error.code}, status=status)
            except web.HTTPException:
                raise
            except Exception as error:
                log.warning('Studio API failed operation=%s error_type=%s', handler.__name__, type(error).__name__)
                return web.json_response({'error': 'Действие не удалось завершить. Проверьте состояние перед повтором.',
                                          'code': 'studio_unavailable'}, status=500)
        return wrapped

    def mini(request):
        svc, actor = context(request)
        return svc, actor, request.match_info['business_id']

    def extension(request, scope='read'):
        header = request.headers.get('Authorization', '')
        if not header.startswith('Bearer ') or len(header) > 100:
            raise Forbidden('Подключите расширение к студии.')
        return service.repo.studio_authenticate(service.settings.owner_id, header[7:], scope, service.now())

    async def empty_body(request):
        value = await json_body(request)
        if not isinstance(value, dict) or value:
            raise InvalidInput('Для этого действия нужен пустой JSON-объект.')

    @endpoint
    async def materials(request):
        svc, actor, business = mini(request)
        if request.method == 'POST':
            return web.json_response(workspace.capture(svc, actor, business, await json_body(request)), status=201)
        archived = request.query.get('archived', '0')
        if archived not in {'0', '1'}:
            raise InvalidInput('Параметр archived должен быть 0 или 1.')
        return web.json_response({'items': svc.repo.studio_materials(svc.settings.owner_id, actor, business,
                                                                    svc.now(), archived=archived == '1')})

    @endpoint
    async def archive(request):
        svc, actor, business = mini(request)
        body = ArchiveInput.model_validate(await json_body(request))
        result = svc.repo.studio_archive_material(svc.settings.owner_id, actor, business,
                                                  request.match_info['material_id'], body.archived, svc.now())
        return web.json_response(result)

    @endpoint
    async def prepare(request):
        svc, actor, business = mini(request)
        return web.json_response(workspace.prepare(svc, actor, business, await json_body(request)), status=202)

    @endpoint
    async def campaigns(request):
        svc, actor, business = mini(request)
        if request.method == 'POST':
            return web.json_response(workspace.prepare(svc, actor, business, await json_body(request), campaign=True), status=202)
        return web.json_response({'items': svc.repo.studio_campaigns(svc.settings.owner_id, actor, business, svc.now())})

    @endpoint
    async def campaign(request):
        svc, actor, business = mini(request)
        return web.json_response(svc.repo.studio_campaign(svc.settings.owner_id, actor, business,
                                                         request.match_info['campaign_id'], svc.now()))

    @endpoint
    async def job(request):
        svc, actor, business = mini(request)
        return web.json_response(svc.repo.studio_job(svc.settings.owner_id, actor, business,
                                                    request.match_info['job_id'], svc.now()))

    @endpoint
    async def passport(request):
        svc, actor, business = mini(request)
        post_id = request.match_info['post_id']
        if request.method == 'GET':
            return web.json_response({'passport': svc.repo.studio_get_passport(svc.settings.owner_id, actor,
                                                                               business, post_id, svc.now())})
        body = PassportInput.model_validate(await json_body(request))
        svc._business(actor, business)
        return web.json_response(await workspace.build_passport(svc, actor, business, post_id, body.revision))

    @endpoint
    async def review_claim(request):
        svc, actor, business = mini(request)
        body = ReviewInput.model_validate(await json_body(request))
        return web.json_response(svc.repo.studio_review_claim(svc.settings.owner_id, actor, business,
            request.match_info['post_id'], request.match_info['claim_id'], body, svc.now()))

    @endpoint
    async def approve_pairing(request):
        svc, actor, business = mini(request)
        throttle(request, 'approval', 12, actor=actor)
        body = ApprovePairing.model_validate(await json_body(request))
        return web.json_response(svc.repo.studio_approve_pairing(svc.settings.owner_id, actor, business, body.code, svc.now()))

    @endpoint
    async def devices(request):
        svc, actor, business = mini(request)
        return web.json_response({'items': svc.repo.studio_devices(svc.settings.owner_id, actor, business, svc.now())})

    @endpoint
    async def revoke_device(request):
        svc, actor, business = mini(request)
        await empty_body(request)
        svc.repo.studio_revoke_device(svc.settings.owner_id, actor, business, request.match_info['device_id'], svc.now())
        return web.json_response({'revoked': True})

    @endpoint
    async def pairing_start(request):
        throttle(request, 'pairing-start', 5)
        body = PairInput.model_validate(await json_body(request))
        return web.json_response(service.repo.studio_begin_pairing(body.device_name, service.now(),
            client_bucket=hashlib.sha256((request.remote or 'unknown').encode()).hexdigest()[:32]), status=201)

    @endpoint
    async def pairing_poll(request):
        throttle(request, 'pairing-poll', 120)
        body = PollInput.model_validate(await json_body(request))
        return web.json_response(service.repo.studio_poll_pairing(service.settings.owner_id,
            request.match_info['pairing_id'], body.poll_secret, service.now()))

    @endpoint
    async def extension_me(request):
        auth = extension(request)
        return web.json_response({key: auth[key] for key in ('company', 'scopes', 'expires_at')})

    @endpoint
    async def extension_materials(request):
        auth = extension(request, 'capture' if request.method == 'POST' else 'read')
        if request.method == 'POST':
            result = workspace.capture(service, auth['actor_id'], auth['business_id'],
                                        await json_body(request), device_id=auth['id'])
            return web.json_response(result, status=201)
        return web.json_response({'items': service.repo.studio_materials(service.settings.owner_id,
            auth['actor_id'], auth['business_id'], service.now(), device_id=auth['id'])})

    @endpoint
    async def extension_prepare(request):
        auth = extension(request, 'prepare')
        return web.json_response(workspace.prepare(service, auth['actor_id'], auth['business_id'],
            await json_body(request), device_id=auth['id']), status=202)

    @endpoint
    async def extension_campaigns(request):
        auth = extension(request, 'prepare' if request.method == 'POST' else 'read')
        if request.method == 'POST':
            return web.json_response(workspace.prepare(service, auth['actor_id'], auth['business_id'],
                await json_body(request), campaign=True, device_id=auth['id']), status=202)
        return web.json_response({'items': service.repo.studio_campaigns(service.settings.owner_id, auth['actor_id'],
            auth['business_id'], service.now(), device_id=auth['id'])})

    @endpoint
    async def extension_campaign(request):
        auth = extension(request)
        return web.json_response(service.repo.studio_campaign(service.settings.owner_id, auth['actor_id'],
            auth['business_id'], request.match_info['campaign_id'], service.now(), device_id=auth['id']))

    @endpoint
    async def extension_job(request):
        auth = extension(request)
        return web.json_response(service.repo.studio_job(service.settings.owner_id, auth['actor_id'],
            auth['business_id'], request.match_info['job_id'], service.now(), device_id=auth['id']))

    @endpoint
    async def extension_disconnect(request):
        auth = extension(request)
        await empty_body(request)
        service.repo.studio_revoke_device(service.settings.owner_id, auth['actor_id'], auth['business_id'], auth['id'], service.now())
        return web.json_response({'revoked': True})

    mini_base = '/mini/api/studio/business/{business_id}'
    ext_base = '/mini/extension/v1'
    app.add_routes([
        web.get(mini_base + '/materials', materials), web.post(mini_base + '/materials', materials),
        web.post(mini_base + '/materials/{material_id}/archive', archive), web.post(mini_base + '/prepare', prepare),
        web.get(mini_base + '/campaigns', campaigns), web.post(mini_base + '/campaigns', campaigns),
        web.get(mini_base + '/campaigns/{campaign_id}', campaign), web.get(mini_base + '/jobs/{job_id}', job),
        web.get(mini_base + '/posts/{post_id}/passport', passport), web.post(mini_base + '/posts/{post_id}/passport', passport),
        web.post(mini_base + '/posts/{post_id}/passport/claims/{claim_id}', review_claim),
        web.post(mini_base + '/pairings/approve', approve_pairing), web.get(mini_base + '/devices', devices),
        web.post(mini_base + '/devices/{device_id}/revoke', revoke_device),
        web.post(ext_base + '/pairings', pairing_start), web.post(ext_base + '/pairings/{pairing_id}/poll', pairing_poll),
        web.get(ext_base + '/me', extension_me), web.get(ext_base + '/materials', extension_materials),
        web.post(ext_base + '/materials', extension_materials), web.post(ext_base + '/prepare', extension_prepare),
        web.get(ext_base + '/campaigns', extension_campaigns), web.post(ext_base + '/campaigns', extension_campaigns),
        web.get(ext_base + '/campaigns/{campaign_id}', extension_campaign), web.get(ext_base + '/jobs/{job_id}', extension_job),
        web.post(ext_base + '/disconnect', extension_disconnect),
    ])
