"""Owner-only admin API against signed sessions and temporary SQLite, without live services."""

import json
from datetime import timedelta
from types import SimpleNamespace

import pytest
from aiohttp.test_utils import TestClient, TestServer

from app.miniapp.server import create_app
from app.shared.errors import Forbidden
from tests.miniapp.test_miniapp_access import OPERATOR, REVIEWER, headers, invite
from tests.test_miniapp import OWNER
from tests.test_miniapp_controls import mini as mini
from tests.test_miniapp_controls import prepared_post

BASE = '/mini/api/admin'


def audit_count(service):
    with service.repo._reader(read_only=True) as conn:
        return conn.execute('SELECT COUNT(*) FROM audit').fetchone()[0]


@pytest.mark.parametrize('actor,role', [(OPERATOR, 'operator'), (REVIEWER, 'reviewer'), (999, None)])
async def test_all_admin_routes_deny_nonowners_before_parsing_or_mutating(mini, actor, role):
    if role:
        invite(mini.service, actor, role)
    auth = headers(mini.service, actor)
    before = audit_count(mini.service)
    for endpoint in ('overview', 'team', 'jobs', 'audit'):
        response = await mini.client.get(BASE + '/' + endpoint, headers=auth)
        assert response.status == 403
        assert response.headers['Cache-Control'] == 'no-store'
    for endpoint in ('team/invite', f'team/{OWNER}'):
        response = await mini.client.post(BASE + '/' + endpoint, headers=auth, data=b'not-json')
        assert response.status == 403
    assert audit_count(mini.service) == before
    assert not mini.service.publisher.sent


async def test_admin_requires_valid_signature_and_is_unavailable_in_public_preview(mini):
    for value in ('', 'forged-session'):
        assert (await mini.client.get(BASE + '/overview', headers={'X-Telegram-Init-Data': value})).status == 403
    async with TestClient(TestServer(create_app())) as client:
        assert (await client.get(BASE + '/overview')).status == 404
        assert (await client.post(BASE + '/team/invite', json={'role': 'operator'})).status == 404
    # A loaded admin script is not authorization; the preview adapter is never served by a live backend.
    assert (await mini.client.get('/mini/admin-preview.js')).status == 404


async def test_state_exposes_owner_capability_and_never_grants_it_to_members(mini):
    state = await (await mini.client.get('/mini/api/state')).json()
    assert state['access']['can_admin'] is True
    for actor, role in ((OPERATOR, 'operator'), (REVIEWER, 'reviewer')):
        invite(mini.service, actor, role)
        state = await (await mini.client.get('/mini/api/state', headers=headers(mini.service, actor))).json()
        assert state['access']['can_admin'] is False


async def test_overview_includes_archived_owned_companies_and_real_counts_without_side_effects(mini):
    service = mini.service
    post = await prepared_post(mini)
    archived = service.create_business(OWNER, 'Архивная компания')
    service.archive_business(OWNER, archived.id, True, archived.name)
    foreign = service.repo.create_business(987654, 'FOREIGN_PRIVATE_COMPANY', 'UTC', service.now())
    service.repo.enqueue_job(foreign.id, 'FOREIGN_PRIVATE_REQUEST', 'foreign', service.now())
    service.request_preparation(OWNER, mini.business.id, 'PRIVATE_JOB_PROMPT', 'second')
    before = audit_count(service)
    usage = service.ai_usage(OWNER)
    result = await (await mini.client.get(BASE + '/overview')).json()
    assert {b['id'] for b in result['companies']} == {mini.business.id, archived.id}
    assert result['counts']['companies'] == 2
    assert result['counts']['active_companies'] == result['counts']['archived_companies'] == 1
    assert result['counts']['posts_total'] == result['counts']['posts_review'] == 1
    assert result['counts']['jobs_pending'] == 1
    assert result['usage'] == usage
    assert set(result['integrations']) == {
        'telegram', 'vk', 'text', 'images', 'moderation', 'knowledge', 'video', 'external_access_checked',
    }
    assert result['integrations']['external_access_checked'] is False
    encoded = json.dumps(result)
    for secret in ('FOREIGN_PRIVATE', 'PRIVATE_JOB_PROMPT', post.text, 'token', 'api_key', 'base_url'):
        assert secret not in encoded
    for endpoint in ('team', 'jobs', 'audit'):
        assert (await mini.client.get(BASE + '/' + endpoint)).status == 200
    assert audit_count(service) == before
    assert service.ai_usage(OWNER) == usage
    assert not service.publisher.sent


async def test_team_invite_is_single_use_hash_only_and_preserves_company_scope(mini):
    response = await mini.client.post(BASE + '/team/invite', json={
        'role': 'reviewer', 'business_id': mini.business.id,
    })
    assert response.status == 201
    invitation = await response.json()
    assert invitation['max_uses'] == 1 and invitation['role'] == 'reviewer'
    assert invitation['start_parameter'].startswith('join_')
    token = invitation['start_parameter'][5:]
    assert mini.service.claim_invite(REVIEWER, token) == 'reviewer'
    with pytest.raises(Forbidden):
        mini.service.claim_invite(4444, token)
    result = await (await mini.client.get(BASE + '/team')).json()
    assert result['owner_id'] == OWNER
    owner = next(m for m in result['items'] if m['actor_id'] == OWNER)
    member = next(m for m in result['items'] if m['actor_id'] == REVIEWER)
    assert owner['role'] == 'owner' and owner['active']
    assert member['role'] == 'reviewer' and member['scope'] == 'selected'
    assert member['companies'] == [{'id': mini.business.id, 'name': mini.business.name, 'role': 'reviewer'}]
    assert token not in json.dumps(result)
    assert 'token_hash' not in json.dumps(result)
    with mini.service.repo._reader() as conn:
        stored = dict(conn.execute('SELECT * FROM access_invites WHERE id=?', (invitation['id'],)).fetchone())
    assert token not in json.dumps(stored)


async def test_overview_counts_uncertain_delivery_separately_from_failures(mini):
    service = mini.service
    post = await prepared_post(mini)
    due = service.now() + timedelta(hours=1)
    post = service.edit_post(OWNER, post.id, post.revision, scheduled_at=due)
    service.approve_post(OWNER, post.id, post.revision)
    service.repo.claim_due_post(due)
    service.repo.fail_publication(post.id, post.revision, 'PRIVATE_DELIVERY_ERROR', True, due)
    result = await (await mini.client.get(BASE + '/overview')).json()
    for counts in (result['counts'], result['companies'][0]):
        assert counts['posts_delivery_unknown'] == 1
        assert counts['posts_failed'] == counts['posts_published'] == 0
        assert counts['posts_total'] == 1
    assert 'PRIVATE_DELIVERY_ERROR' not in json.dumps(result)
    assert not service.publisher.sent


async def test_role_changes_and_revocation_apply_to_current_sessions_and_old_approvals(mini):
    service = mini.service
    post = await prepared_post(mini)
    existing = service.repo.create_access_invite(OWNER, 'operator', 1,
                                               service.now() + timedelta(hours=1), service.now())
    service.claim_invite(OPERATOR, existing['token'])
    post = service.edit_post(OPERATOR, post.id, post.revision,
                             scheduled_at=service.now() + timedelta(hours=1))
    approved = service.approve_post(OPERATOR, post.id, post.revision)
    assert service.repo.approval_allowed(OWNER, approved)
    auth = headers(service, OPERATOR)
    for role in ('reviewer', 'operator'):
        response = await mini.client.post(BASE + f'/team/{OPERATOR}', json={'role': role})
        assert response.status == 200
        assert await response.json() == {'saved': True, 'actor_id': OPERATOR, 'role': role}
        assert service.access_role(OPERATOR) == role
        assert not service.repo.approval_allowed(OWNER, approved)
    with pytest.raises(Forbidden):
        service.claim_invite(OPERATOR, existing['token'])
    assert (await mini.client.post(BASE + f'/team/{OPERATOR}', json={'role': 'none'})).status == 200
    assert (await mini.client.get('/mini/api/state', headers=auth)).status == 403
    result = await (await mini.client.get(BASE + '/team')).json()
    member = next(m for m in result['items'] if m['actor_id'] == OPERATOR)
    assert member['role'] == 'none' and not member['active'] and member['revoked_at']
    # Admin can re-grant a known account; revoked approvals still do not return.
    assert (await mini.client.post(BASE + f'/team/{OPERATOR}', json={'role': 'operator'})).status == 200
    assert not service.repo.approval_allowed(OWNER, approved)
    assert (await mini.client.get('/mini/api/state', headers=auth)).status == 200
    assert not service.publisher.sent


async def test_admin_never_changes_owner_or_unknown_or_foreign_members(mini):
    assert (await mini.client.post(BASE + f'/team/{OWNER}', json={'role': 'none'})).status == 400
    assert (await mini.client.post(BASE + '/team/12345', json={'role': 'operator'})).status == 404
    foreign = mini.service.repo.create_access_invite(9999, 'reviewer', 1,
                                                    mini.service.now() + timedelta(hours=1), mini.service.now())
    mini.service.repo.claim_access_invite(9999, 12345, foreign['token'], mini.service.now())
    assert (await mini.client.post(BASE + '/team/12345', json={'role': 'operator'})).status == 404
    assert mini.service.repo.access_role(9999, 12345) == 'reviewer'
    result = await (await mini.client.get(BASE + '/team')).json()
    assert all(member['actor_id'] != 12345 for member in result['items'])


async def test_vk_sessions_share_owner_boundary_and_immediate_revocation(mini):
    invite(mini.service, OPERATOR, 'operator')
    mini.service.vk = SimpleNamespace(session_actor=lambda token: OWNER if token == 'owner-session' else OPERATOR)
    assert (await mini.client.get(BASE + '/overview', headers={'X-Studio-Session': 'owner-session'})).status == 200
    assert (await mini.client.get(BASE + '/overview', headers={'X-Studio-Session': 'member-session'})).status == 403
    assert (await mini.client.post(BASE + f'/team/{OPERATOR}',
                                  headers={'X-Studio-Session': 'owner-session'}, json={'role': 'none'})).status == 200
    assert (await mini.client.get('/mini/api/state', headers={'X-Studio-Session': 'member-session'})).status == 403


@pytest.mark.parametrize('body', [
    {'role': 'owner'}, {'role': 'reviewer', 'hours': 0}, {'role': 'reviewer', 'hours': 721},
    {'role': 'reviewer', 'max_uses': 101}, {'role': 'reviewer', 'max_uses': True},
    {'role': 'reviewer', 'unexpected': 'value'},
])
async def test_invitation_input_limits_are_enforced_before_write(mini, body):
    before = audit_count(mini.service)
    assert (await mini.client.post(BASE + '/team/invite', json=body)).status == 400
    assert audit_count(mini.service) == before


@pytest.mark.parametrize('query', ['limit=0', 'limit=101', 'limit=-1', 'limit=1.5', 'limit=true',
                                 'limit=1&limit=2', 'unknown=1', 'business_id='])
async def test_admin_list_query_limits_and_unknown_fields(mini, query):
    for endpoint in ('jobs', 'audit'):
        assert (await mini.client.get(BASE + '/' + endpoint + '?' + query)).status == 400
    assert (await mini.client.get(BASE + '/jobs?status=unknown')).status == 400


async def test_jobs_are_bounded_filtered_and_exclude_requests_errors_and_other_owners(mini):
    service = mini.service
    first = service.request_preparation(OWNER, mini.business.id, 'PRIVATE_PROMPT_1', 'admin-first')
    second = service.request_preparation(OWNER, mini.business.id, 'PRIVATE_PROMPT_2', 'admin-second')
    service.repo.fail_job(first.id, 'PRIVATE_PROVIDER_RESPONSE', service.now())
    foreign = service.repo.create_business(9999, 'FOREIGN_PRIVATE', 'UTC', service.now())
    service.repo.enqueue_job(foreign.id, 'FOREIGN_REQUEST', 'foreign', service.now())
    bounded = await (await mini.client.get(BASE + '/jobs?limit=1')).json()
    assert len(bounded['items']) == 1 and bounded['more'] is True
    result = await (await mini.client.get(BASE + '/jobs?status=pending&business_id=' + mini.business.id)).json()
    assert [job['id'] for job in result['items']] == [second.id]
    assert result['items'][0]['can_cancel'] is True
    text = await (await mini.client.get(BASE + '/jobs')).text()
    assert 'PRIVATE_' not in text and 'FOREIGN_' not in text
    assert 'dedup_key' not in text and 'request"' not in text and 'error"' not in text
    for endpoint in ('jobs', 'audit'):
        assert (await mini.client.get(BASE + '/' + endpoint + '?business_id=' + foreign.id)).status == 403
    assert (await mini.client.post(BASE + '/team/invite', json={
        'role': 'operator', 'business_id': foreign.id,
    })).status == 403


async def test_audit_is_owner_scoped_sanitized_and_does_not_echo_request_ids(mini):
    service = mini.service
    foreign = service.repo.create_business(9999, 'FOREIGN_PRIVATE', 'UTC', service.now())
    with service.repo._transaction() as conn:
        service.repo._audit(conn, 'business', mini.business.id, 'changed', service.now(),
                            actor_id=OWNER, prompt='SECRET_PROMPT', token='SECRET_KEY', error='SECRET_ERROR')
        service.repo._audit(conn, 'manual_draft', mini.business.id + ':SECRET_REQUEST_ID', 'created', service.now(),
                            business_id=mini.business.id, actor_id=OWNER)
        service.repo._audit(conn, 'business', foreign.id, 'changed', service.now(), actor_id=9999)
    before = audit_count(service)
    response = await mini.client.get(BASE + '/audit?business_id=' + mini.business.id + '&limit=2')
    assert response.status == 200
    result = await response.json()
    assert len(result['items']) == 2 and result['more']
    assert result['items'][0]['entity_id'] == mini.business.id
    for item in result['items']:
        assert set(item) == {'id', 'at', 'entity_type', 'entity_id', 'action',
                             'business_id', 'business_name', 'actor_id'}
    encoded = await (await mini.client.get(BASE + '/audit')).text()
    assert 'SECRET_' not in encoded and 'FOREIGN_' not in encoded and foreign.id not in encoded
    assert audit_count(service) == before
