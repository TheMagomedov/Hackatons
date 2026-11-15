import json
from datetime import timedelta

import pytest

from app.shared.errors import Conflict, Forbidden, NotFound, RateLimited
from tests.studio.conftest import OPERATOR, OWNER, REVIEWER, grant, pair


async def test_pairing_hashes_both_secrets_is_single_company_and_recovers_lost_response(studio):
    service, repo = studio.service, studio.repo
    created = repo.studio_begin_pairing('My browser', service.now())
    assert repo.studio_poll_pairing(OWNER, created['pairing_id'], created['poll_secret'], service.now())['status'] == 'pending'
    with pytest.raises(Forbidden):
        repo.studio_poll_pairing(OWNER, created['pairing_id'], 'x' * 43, service.now())
    second_company = service.create_business(OWNER, 'Другая компания')
    approval = repo.studio_approve_pairing(OWNER, OWNER, studio.business.id, created['code'].lower(), service.now())
    assert approval['company']['id'] == studio.business.id
    with pytest.raises(Conflict):
        repo.studio_approve_pairing(OWNER, OWNER, second_company.id, created['code'], service.now())
    issued = repo.studio_poll_pairing(OWNER, created['pairing_id'], created['poll_secret'], service.now())
    replay = repo.studio_poll_pairing(OWNER, created['pairing_id'], created['poll_secret'], service.now())
    assert issued == replay and issued['scopes'] == ['read', 'capture', 'prepare']
    assert issued['company']['id'] == studio.business.id
    with repo._reader() as conn:
        saved = json.dumps([dict(row) for row in conn.execute('SELECT * FROM studio_pairings')])
        saved += json.dumps([dict(row) for row in conn.execute('SELECT * FROM studio_devices')])
        saved += json.dumps([dict(row) for row in conn.execute('SELECT * FROM audit')])
    assert created['poll_secret'] not in saved and issued['access_token'] not in saved
    for scope in ('publish', 'approve', 'admin'):
        with pytest.raises(Forbidden):
            repo.studio_authenticate(OWNER, issued['access_token'], scope, service.now())


async def test_pairing_ttl_reviewer_denial_and_bounded_creation(studio):
    service, repo = studio.service, studio.repo
    grant(studio, REVIEWER, 'reviewer')
    created = repo.studio_begin_pairing('Browser', service.now())
    with pytest.raises(Forbidden):
        repo.studio_approve_pairing(OWNER, REVIEWER, studio.business.id, created['code'], service.now())
    later = service.now() + timedelta(minutes=11)
    with pytest.raises(NotFound):
        repo.studio_approve_pairing(OWNER, OWNER, studio.business.id, created['code'], later)
    with pytest.raises(Forbidden):
        repo.studio_poll_pairing(OWNER, created['pairing_id'], created['poll_secret'], later)
    for _ in range(4):
        repo.studio_begin_pairing('Browser', service.now())
    with pytest.raises(RateLimited):
        repo.studio_begin_pairing('Browser', service.now())


@pytest.mark.parametrize('action', ['device', 'member', 'company', 'expire'])
async def test_revocation_and_regrant_cannot_revive_a_device(studio, action):
    service, repo = studio.service, studio.repo
    grant(studio)
    linked = pair(studio, OPERATOR)
    now = service.now()
    if action == 'device':
        repo.studio_revoke_device(OWNER, OWNER, studio.business.id, linked.device['id'], now)
    elif action == 'member':
        repo.revoke_access_member(OWNER, OPERATOR, now)
        grant(studio)
    elif action == 'company':
        service.set_company_access(OWNER, studio.business.id, OPERATOR, 'none', 'selected')
        service.set_company_access(OWNER, studio.business.id, OPERATOR, 'operator', 'selected')
    else:
        now += timedelta(hours=25)
    with pytest.raises(Forbidden):
        repo.studio_authenticate(OWNER, linked.token, 'read', now)
    with pytest.raises(Forbidden):
        repo.studio_poll_pairing(OWNER, linked.pending['pairing_id'], linked.pending['poll_secret'], now)


async def test_operator_cannot_revoke_another_operator_device_or_cross_company(studio):
    grant(studio)
    linked = pair(studio)
    with pytest.raises(Forbidden):
        studio.repo.studio_revoke_device(OWNER, OPERATOR, studio.business.id, linked.device['id'], studio.service.now())
    assert studio.repo.studio_devices(OWNER, OPERATOR, studio.business.id, studio.service.now()) == []
    assert 'token_hash' not in json.dumps(studio.repo.studio_devices(OWNER, OWNER, studio.business.id, studio.service.now()))
    other = studio.service.create_business(OWNER, 'Other')
    with pytest.raises(Forbidden):
        studio.repo.studio_materials(OWNER, OWNER, other.id, studio.service.now(), device_id=linked.device['id'])
