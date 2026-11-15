import asyncio
import json

from aiohttp.test_utils import TestClient, TestServer

from app.miniapp.server import create_app
from tests.studio.conftest import OWNER, material, pair, queued
from tests.test_miniapp import TOKEN, signed_data

BASE = '/mini/extension/v1'


async def test_real_routes_pair_capture_prepare_and_deny_elevated_routes(studio):
    service = studio.service
    prefix = f'/mini/api/studio/business/{studio.business.id}'
    signed = {'X-Telegram-Init-Data': signed_data(service.now())}
    async with TestClient(TestServer(create_app(service, token=TOKEN))) as client:
        response = await client.post(BASE + '/pairings', json={'device_name': 'Browser'})
        assert response.status == 201
        pending = await response.json()
        poll = f"{BASE}/pairings/{pending['pairing_id']}/poll"
        assert (await (await client.post(poll, json={'poll_secret': pending['poll_secret']})).json())['status'] == 'pending'
        response = await client.post(prefix + '/pairings/approve', json={'code': pending['code']}, headers=signed)
        assert response.status == 200, await response.text()
        approved = await (await client.post(poll, json={'poll_secret': pending['poll_secret']})).json()
        auth = {'Authorization': 'Bearer ' + approved['access_token']}
        response = await client.get(BASE + '/me', headers=auth)
        assert response.status == 200
        assert (await response.json())['company']['id'] == studio.business.id
        # Browser sessions never satisfy the separate Telegram/VK authentication boundary.
        for path in (prefix + '/devices', '/mini/api/state', '/mini/api/admin/state'):
            assert (await client.get(path, headers=auth)).status == 403
        assert (await client.post('/mini/api/post/absent/approve', json={'revision': 1}, headers=auth)).status == 403
        assert (await client.post('/mini/api/post/absent/publish-now', json={'revision': 1}, headers=auth)).status == 403
        body = {'title': 'Selected', 'url': 'https://example.com/article',
                'text': 'Листовое стекло толщиной 6 мм.', 'purpose': 'own', 'request_id': 'capture-click'}
        assert (await client.post(BASE + '/materials', json={**body, 'business_id': 'other'}, headers=auth)).status == 400
        response = await client.post(BASE + '/materials', json=body, headers=auth)
        assert response.status == 201, await response.text()
        captured = await response.json()
        job_request = {'material_id': captured['id'], 'brief': 'Полезный пост.', 'request_id': 'prepare-click'}
        response = await client.post(BASE + '/prepare', json=job_request, headers=auth)
        assert response.status == 202, await response.text()
        result = await response.json()
        assert (await (await client.post(BASE + '/prepare', json=job_request, headers=auth)).json())['job']['id'] == result['job']['id']
        assert await service.prepare_next_job()
        response = await client.get(BASE + '/jobs/' + result['job']['id'], headers=auth)
        state = await response.json()
        assert state['job']['status'] == 'done' and len(state['post_ids']) == 1, state
        assert (await client.get(BASE + '/campaigns/missing', headers=auth)).status == 404
        assert (await client.post(BASE + '/disconnect', json={}, headers=auth)).status == 200
        assert (await client.get(BASE + '/me', headers=auth)).status == 403
        assert service.publisher.sent == []


async def test_device_revoked_while_body_is_read_cannot_write_material(studio, monkeypatch):
    service, repo = studio.service, studio.repo
    linked = pair(studio)
    entered, release = asyncio.Event(), asyncio.Event()
    original = repo.studio_authenticate

    def observed_auth(*args, **kwargs):
        result = original(*args, **kwargs)
        entered.set()
        return result

    monkeypatch.setattr(repo, 'studio_authenticate', observed_auth)
    raw = json.dumps({'title': 'Slow capture', 'url': 'https://example.com/slow',
                      'text': 'Материал на проверку.', 'purpose': 'own', 'request_id': 'slow'}).encode()

    async def chunks():
        yield raw[:3]
        await release.wait()
        yield raw[3:]

    async with TestClient(TestServer(create_app(service, token=TOKEN))) as client:
        async def send():
            return await client.post(BASE + '/materials', data=chunks(),
                headers={'Authorization': 'Bearer ' + linked.token, 'Content-Type': 'application/json'})

        running = asyncio.create_task(send())
        await asyncio.wait_for(entered.wait(), 3)
        repo.studio_revoke_device(OWNER, OWNER, studio.business.id, linked.device['id'], service.now())
        release.set()
        response = await asyncio.wait_for(running, 3)
        assert response.status == 403, await response.text()
        assert repo.studio_materials(OWNER, OWNER, studio.business.id, service.now()) == []


async def test_invalid_pair_approval_attempts_are_rate_limited_even_when_transaction_rolls_back(studio):
    prefix = f'/mini/api/studio/business/{studio.business.id}'
    signed = {'X-Telegram-Init-Data': signed_data(studio.service.now())}
    async with TestClient(TestServer(create_app(studio.service, token=TOKEN))) as client:
        for _ in range(12):
            assert (await client.post(prefix + '/pairings/approve', json={'code': 'ZZZZ-ZZZZ'}, headers=signed)).status == 404
        assert (await client.post(prefix + '/pairings/approve', json={'code': 'ZZZZ-ZZZZ'}, headers=signed)).status == 429


async def test_jobs_and_passport_transport_has_concrete_result_ids(studio):
    request = queued(studio, selected=material(studio))
    assert await studio.service.prepare_next_job()
    prefix = f'/mini/api/studio/business/{studio.business.id}'
    signed = {'X-Telegram-Init-Data': signed_data(studio.service.now())}
    async with TestClient(TestServer(create_app(studio.service, token=TOKEN))) as client:
        state = await (await client.get(prefix + '/jobs/' + request['job']['id'], headers=signed)).json()
        assert state['job']['status'] == 'done' and len(state['post_ids']) == 1
        post_id = state['post_ids'][0]
        route = prefix + '/posts/' + post_id + '/passport'
        assert (await (await client.get(route, headers=signed)).json()) == {'passport': None}
        response = await client.post(route, json={'revision': 1}, headers=signed)
        assert response.status == 200, await response.text()
        result = await response.json()
        assert result['post_id'] == post_id and result['claims'][0]['status'] == 'unreviewed'
        assert (await (await client.get(route, headers=signed)).json())['passport'] == result


async def test_preview_server_cannot_pair_an_external_device():
    async with TestClient(TestServer(create_app())) as client:
        response = await client.post(BASE + '/pairings', json={'device_name': 'Browser'})
        assert response.status == 404
