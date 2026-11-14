"""Secondary administrator API invariants with temporary SQLite and fake providers only."""

import asyncio
from datetime import timedelta
from types import SimpleNamespace

import pytest
from aiohttp.test_utils import TestClient, TestServer

from app.config import Settings
from app.core.runtime import build_runtime
from app.miniapp import server
from tests.test_miniapp import OWNER, TOKEN, signed_data
from tests.test_miniapp_controls import prepared_post

SECOND = 5005
ORDINARY = 6006
FOREIGN = 7007
BASE = '/mini/api/admin'


def auth(service, actor):
    return {'X-Telegram-Init-Data': signed_data(service.now(), actor=actor)}


def admit(service, actor, role='operator', *, business_id=None):
    invite = service.repo.create_access_invite(
        OWNER, role, 1, service.now() + timedelta(hours=1), service.now(), business_id=business_id,
    )
    return service.claim_invite(actor, invite['token'])


@pytest.fixture
async def secondary(tmp_path):
    runtime = await build_runtime(Settings(owner_id=OWNER, data_dir=tmp_path, admin_telegram_ids=(SECOND,)))
    service = runtime.service
    try:
        async with TestClient(TestServer(server.create_app(service, token=TOKEN))) as client:
            client.session.headers.update(auth(service, OWNER))
            business = service.create_business(OWNER, 'Первая компания')
            yield SimpleNamespace(service=service, client=client, business=business, runtime=runtime,
                                  prefix=f'/mini/api/business/{business.id}')
    finally:
        await runtime.close()


async def test_configured_id_without_active_operator_membership_never_gets_admin_api(secondary):
    ctx = secondary
    headers = auth(ctx.service, SECOND)
    assert (await ctx.client.get(BASE + '/overview', headers=headers)).status == 403
    assert (await ctx.client.post(BASE + '/team/invite', headers=headers, data=b'not-json')).status == 403
    assert admit(ctx.service, SECOND, 'reviewer') == 'reviewer'
    state = await (await ctx.client.get('/mini/api/state', headers=headers)).json()
    assert state['access'] == {'role': 'reviewer', 'can_write': False, 'can_admin': False}
    for path in ('overview', 'team', 'jobs', 'audit'):
        assert (await ctx.client.get(BASE + '/' + path, headers=headers)).status == 403
    assert admit(ctx.service, ORDINARY) == 'operator'
    assert (await ctx.client.get(BASE + '/overview', headers=auth(ctx.service, ORDINARY))).status == 403
    assert not ctx.service.publisher.sent


async def test_secondary_admin_reads_all_canonical_companies_and_creates_under_original_owner(secondary):
    ctx = secondary
    other = ctx.service.create_business(OWNER, 'Вторая компания')
    foreign = ctx.service.repo.create_business(FOREIGN, 'FOREIGN_PRIVATE', 'UTC', ctx.service.now())
    binding = ctx.service.repo.runtime_binding()
    # A previous company-scoped invitation does not create a second owner or data partition.
    assert admit(ctx.service, SECOND, business_id=ctx.business.id) == 'admin'
    headers = auth(ctx.service, SECOND)
    state = await (await ctx.client.get('/mini/api/state?business=' + other.id, headers=headers)).json()
    assert state['access'] == {'role': 'admin', 'can_write': True, 'can_admin': True}
    assert {item['id'] for item in state['businesses']} == {ctx.business.id, other.id}
    overview = await (await ctx.client.get(BASE + '/overview', headers=headers)).json()
    assert {item['id'] for item in overview['companies']} == {ctx.business.id, other.id}
    for path in ('jobs', 'audit'):
        assert (await ctx.client.get(BASE + '/' + path + '?business_id=' + foreign.id,
                                    headers=headers)).status == 403
    response = await ctx.client.post('/mini/api/business', headers=headers, json={'name': 'Создана администратором'})
    assert response.status == 201
    created = ctx.service.repo.get_business((await response.json())['id'])
    assert created.owner_id == OWNER and created.owner_id != SECOND
    assert ctx.service.repo.runtime_binding() == binding
    assert ctx.service.settings.owner_id == OWNER
    team = await (await ctx.client.get(BASE + '/team', headers=headers)).json()
    assert team['owner_id'] == OWNER
    member = next(item for item in team['items'] if item['actor_id'] == SECOND)
    assert member['role'] == 'admin' and member['configured_admin'] is True
    assert member['scope'] == 'all'
    assert not ctx.service.publisher.sent


async def test_secondary_invite_and_membership_audit_record_real_actor_and_canonical_owner(secondary):
    ctx = secondary
    admit(ctx.service, SECOND)
    headers = auth(ctx.service, SECOND)
    response = await ctx.client.post(BASE + '/team/invite', headers=headers, json={'role': 'reviewer'})
    assert response.status == 201
    invite = await response.json()
    assert ctx.service.claim_invite(ORDINARY, invite['start_parameter'][5:]) == 'reviewer'
    with ctx.service.repo._reader(read_only=True) as conn:
        row = conn.execute('SELECT owner_id FROM access_invites WHERE id=?', (invite['id'],)).fetchone()
        assert row['owner_id'] == OWNER
    events = ctx.service.repo.audit_events('access_invite', invite['id'])
    created = next(event for event in events if event['action'] == 'created')
    assert created['details']['actor_id'] == SECOND
    assert created['details']['owner_id'] == OWNER
    response = await ctx.client.post(BASE + f'/team/{ORDINARY}', headers=headers, json={'role': 'operator'})
    assert response.status == 200
    changed = [event for event in ctx.service.repo.audit_events('access_member', str(ORDINARY))
               if event['action'] == 'role_changed'][-1]
    assert changed['details']['actor_id'] == SECOND
    assert changed['details']['owner_id'] == OWNER
    assert ctx.service.access_role(ORDINARY) == 'operator'
    assert ctx.service.access_role(SECOND) == 'admin'
    assert not ctx.service.publisher.sent


async def test_secondary_admin_cannot_change_owner_or_restrict_an_effective_admin_by_company(secondary):
    ctx = secondary
    admit(ctx.service, SECOND)
    admit(ctx.service, ORDINARY)
    headers = auth(ctx.service, SECOND)
    binding = ctx.service.repo.runtime_binding()
    for role in ('none', 'reviewer', 'operator'):
        assert (await ctx.client.post(BASE + f'/team/{OWNER}', headers=headers, json={'role': role})).status == 400
    assert (await ctx.client.post(secondary.prefix + '/team', headers=headers, json={
        'actor_id': SECOND, 'role': 'none', 'scope': 'selected',
    })).status == 400
    assert (await ctx.client.post(secondary.prefix + '/team', headers=headers, json={
        'actor_id': ORDINARY, 'role': 'reviewer', 'scope': 'selected',
    })).status == 200
    event = ctx.service.repo.audit_events('company_access', str(ORDINARY))[-1]
    assert event['details']['actor_id'] == SECOND
    assert event['details']['owner_id'] == OWNER
    assert ctx.service.access_role(OWNER) == 'owner'
    assert ctx.service.access_role(SECOND) == 'admin'
    assert ctx.service.repo.runtime_binding() == binding


async def test_downgrade_revoke_and_operator_regrant_apply_to_the_same_signed_session(secondary):
    ctx = secondary
    admit(ctx.service, SECOND)
    headers = auth(ctx.service, SECOND)
    assert (await ctx.client.get(BASE + '/overview', headers=headers)).status == 200
    for role in ('reviewer', 'none'):
        assert (await ctx.client.post(BASE + f'/team/{SECOND}', json={'role': role})).status == 200
        assert (await ctx.client.get(BASE + '/overview', headers=headers)).status == 403
        assert (await ctx.client.post(BASE + '/team/invite', headers=headers, data=b'not-json')).status == 403
        team = await (await ctx.client.get(BASE + '/team')).json()
        member = next(item for item in team['items'] if item['actor_id'] == SECOND)
        assert member['role'] == role and member['configured_admin'] is True
        assert (await ctx.client.post(BASE + f'/team/{SECOND}', json={'role': 'operator'})).status == 200
        state = await (await ctx.client.get('/mini/api/state', headers=headers)).json()
        assert state['access'] == {'role': 'admin', 'can_write': True, 'can_admin': True}
    assert ctx.service.settings.owner_id == OWNER
    assert not ctx.service.publisher.sent


async def test_secondary_admin_may_explicitly_downgrade_itself_but_cannot_regrant_afterward(secondary):
    ctx = secondary
    admit(ctx.service, SECOND)
    headers = auth(ctx.service, SECOND)
    assert (await ctx.client.post(BASE + f'/team/{SECOND}', headers=headers, json={'role': 'reviewer'})).status == 200
    assert ctx.service.access_role(SECOND) == 'reviewer'
    assert (await ctx.client.post(BASE + f'/team/{SECOND}', headers=headers,
                                  json={'role': 'operator'})).status == 403
    event = [event for event in ctx.service.repo.audit_events('access_member', str(SECOND))
             if event['action'] == 'role_changed'][-1]
    assert event['details']['actor_id'] == SECOND
    assert ctx.service.access_role(OWNER) == 'owner'


async def test_secondary_approval_records_actual_actor_and_never_changes_data_ownership(secondary):
    ctx = secondary
    service = ctx.service
    service.add_text_source(OWNER, ctx.business.id, 'Свежий хлеб каждый день')
    profile = await service.analyze_business(OWNER, ctx.business.id)
    service.confirm_profile(OWNER, ctx.business.id, profile.profile_version)
    await service.connect_channel(OWNER, ctx.business.id, '@bakery')
    admit(service, SECOND)
    post = await prepared_post(ctx)
    headers = auth(service, SECOND)
    response = await ctx.client.post(f'/mini/api/post/{post.id}/edit', headers=headers, json={
        'revision': post.revision, 'scheduled_at': (service.now() + timedelta(hours=1)).isoformat(),
    })
    assert response.status == 200
    updated = await response.json()
    response = await ctx.client.post(f'/mini/api/post/{post.id}/approve', headers=headers,
                                    json={'revision': updated['revision']})
    assert response.status == 200
    assert (await response.json())['approved_by'] == SECOND
    assert service.repo.get_business(ctx.business.id).owner_id == OWNER
    assert service.repo.approval_allowed(OWNER, service.get_post(OWNER, post.id))
    assert not service.publisher.sent


@pytest.mark.parametrize('action', ['self-regrant', 'invite'])
@pytest.mark.parametrize('revocation', ['none', 'reviewer'])
async def test_admin_revoked_while_body_is_read_cannot_commit_privileged_mutation(
    secondary, monkeypatch, action, revocation,
):
    ctx = secondary
    admit(ctx.service, SECOND)
    await ctx.client.close()
    started, resume = asyncio.Event(), asyncio.Event()
    original_body = server.json_body
    target = BASE + (f'/team/{SECOND}' if action == 'self-regrant' else '/team/invite')

    async def held_body(request):
        value = await original_body(request)
        if request.path == target:
            started.set()
            await resume.wait()
        return value

    monkeypatch.setattr(server, 'json_body', held_body)
    with ctx.service.repo._reader(read_only=True) as conn:
        invites_before = conn.execute('SELECT COUNT(*) FROM access_invites').fetchone()[0]
    async with TestClient(TestServer(server.create_app(ctx.service, token=TOKEN))) as client:
        pending = asyncio.create_task(client.post(target, headers=auth(ctx.service, SECOND),
                                                 json={'role': 'operator'}))
        try:
            await asyncio.wait_for(started.wait(), timeout=3)
            # Simulate the owner's completed revocation while the prior request is in flight.
            ctx.service.repo.admin_set_member_role(OWNER, SECOND, revocation, ctx.service.now(), performed_by=OWNER)
            resume.set()
            response = await asyncio.wait_for(pending, timeout=3)
            assert response.status == 403
        finally:
            resume.set()
            if not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
    assert ctx.service.access_role(SECOND) == (None if revocation == 'none' else 'reviewer')
    with ctx.service.repo._reader(read_only=True) as conn:
        assert conn.execute('SELECT COUNT(*) FROM access_invites').fetchone()[0] == invites_before
    assert not ctx.service.publisher.sent
