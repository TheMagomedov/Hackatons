"""Configured co-admins keep the canonical owner and remain governed by the durable ACL."""

import json
import os
from datetime import timedelta
from unittest.mock import patch

import pytest
from pydantic import ValidationError

from app.config import Settings
from app.core.service import BackendService
from app.shared.errors import Forbidden, InvalidInput
from app.storage import Repository
from tests.access.test_access import grant
from tests.core.test_product_controls import prepare
from tests.core.test_service import OWNER

ADMIN, OPERATOR, VIEWER, OUTSIDER = 2002, 2003, 3003, 4004


def configured_service(setup, ids=(ADMIN,)):
    old = setup.service
    setup.service = BackendService(
        old.repo, old.files, old.settings.model_copy(update={'admin_telegram_ids': ids}),
        old.ai, old.images, old.publisher, old.notifier, old.reporter, clock=old.clock,
        safety=old.safety, knowledge=old.knowledge, telemetry=old.telemetry,
    )
    return setup.service


def test_config_accepts_optional_comma_ids_and_deduplicates_without_changing_owner(tmp_path):
    assert Settings().admin_telegram_ids == ()
    assert Settings(admin_telegram_ids=' ').admin_telegram_ids == ()
    assert Settings(admin_telegram_ids=' 2002, 3003,2002 ').admin_telegram_ids == (2002, 3003)
    assert Settings(admin_telegram_ids=[2002, 2002, 3003]).admin_telegram_ids == (2002, 3003)
    with patch.dict(os.environ, {'APP_MODE': 'demo', 'OWNER_TELEGRAM_ID': str(OWNER),
                                'ADMIN_TELEGRAM_IDS': f'{ADMIN}, {VIEWER}, {ADMIN}'}, clear=True):
        settings = Settings.from_env(tmp_path / 'absent-config')
    assert settings.owner_id == OWNER and settings.admin_telegram_ids == (ADMIN, VIEWER)


@pytest.mark.parametrize('ids', [
    None, True, 2002, (True,), (0,), (-1,), (1.5,), ('2002',), {2002},
    '0', '-2', '+2', '2.0', '１', '1,,2', '1,', 'name', '9223372036854775808',
    tuple(range(1, 22)),
])
def test_admin_ids_reject_ambiguous_invalid_or_unbounded_values(ids):
    with pytest.raises(ValidationError):
        Settings(admin_telegram_ids=ids)


async def test_configuration_never_grants_membership_or_elevates_reviewers(setup):
    before = setup.repo.list_access(OWNER)
    service = configured_service(setup, (ADMIN, VIEWER, OUTSIDER))
    assert setup.repo.list_access(OWNER) == before
    assert service.access_role(ADMIN) is None and not service.can_admin(ADMIN)
    grant(service, VIEWER, 'reviewer')
    grant(service, OPERATOR, 'operator')
    for actor in (VIEWER, OPERATOR, OUTSIDER):
        assert not service.can_admin(actor)
        with pytest.raises(Forbidden):
            service.require_admin(actor)
    grant(service, ADMIN, 'operator')
    assert service.require_admin(ADMIN) == 'admin'
    assert service.require_admin(OWNER) == 'owner'
    with service.repo._reader(read_only=True) as conn:
        assert conn.execute('SELECT role FROM access_members WHERE owner_id=? AND actor_id=?',
                            (OWNER, ADMIN)).fetchone()[0] == 'operator'
    for actor in (VIEWER, OPERATOR, OUTSIDER):
        with pytest.raises(Forbidden):
            service.company_team(actor, setup.business.id)
        with pytest.raises(Forbidden):
            service.archive_business(actor, setup.business.id, True, setup.business.name)


async def test_admin_config_is_process_local_and_canonical_identity_and_schema_stay_fixed(setup):
    setup.repo.bind_runtime('demo', OWNER, adopt_legacy=True)
    grant(setup.service, ADMIN, 'operator')
    before = setup.repo.list_access(OWNER)
    with setup.repo._reader(read_only=True) as conn:
        schema = conn.execute('PRAGMA user_version').fetchone()[0]
    service = configured_service(setup)
    assert setup.repo.list_access(OWNER) == before
    assert service.settings.owner_id == OWNER
    assert setup.repo.runtime_binding() == {'mode': 'demo', 'owner_id': OWNER}
    created = service.create_business(ADMIN, 'Created by second account')
    assert created.owner_id == OWNER
    with setup.repo._reader(read_only=True) as conn:
        assert conn.execute('PRAGMA user_version').fetchone()[0] == schema
    fresh = Repository(setup.repo.db_path)
    try:
        assert fresh.access_role(OWNER, ADMIN) == 'operator'
        fresh.configure_admins(OWNER, (ADMIN,))
        assert fresh.access_role(OWNER, ADMIN) == 'admin'
        fresh.configure_admins(OWNER, ())
        assert fresh.access_role(OWNER, ADMIN) == 'operator'
    finally:
        fresh.close()
    assert setup.repo.audit_events('workspace_action', created.name)[-1]['details']['actor_id'] == ADMIN


async def test_admin_has_all_owned_companies_but_cannot_cross_workspace_or_limit_admin_scope(setup):
    service = setup.service
    grant(service, ADMIN, 'operator')
    grant(service, OPERATOR, 'operator')
    other = service.create_business(OWNER, 'Another owned company')
    service.set_company_access(OWNER, setup.business.id, ADMIN, 'none', 'selected')
    assert service.list_businesses(ADMIN) == []
    service = configured_service(setup)
    assert {b.id for b in service.list_businesses(ADMIN)} == {setup.business.id, other.id}
    assert service.repo.business_role(OWNER, ADMIN, other.id) == 'admin'
    foreign = service.repo.create_business(9999, 'Foreign workspace', 'UTC', service.now())
    invite = service.repo.create_access_invite(9999, 'operator', 1,
                                               service.now() + timedelta(hours=1), service.now())
    assert service.repo.claim_access_invite(9999, ADMIN, invite['token'], service.now()) == 'operator'
    assert service.repo.business_role(OWNER, ADMIN, foreign.id) is None
    with pytest.raises(Forbidden):
        service.get_business(ADMIN, foreign.id)
    with pytest.raises(InvalidInput, match='всем компаниям'):
        service.set_company_access(ADMIN, other.id, ADMIN, 'none', 'selected')
    team = service.repo.admin_team(OWNER)
    member = next(member for member in team['items'] if member['actor_id'] == ADMIN)
    assert member['role'] == 'admin' and member['configured_admin']
    assert member['scope'] == 'all' and member['companies'] == []
    with service.repo._reader(read_only=True) as conn:
        prior_grants = [tuple(row) for row in conn.execute('SELECT * FROM company_members WHERE actor_id=?', (ADMIN,))]
    scoped = service.repo.create_access_invite(OWNER, 'operator', 1, service.now() + timedelta(hours=1),
                                               service.now(), business_id=other.id)
    assert service.claim_invite(ADMIN, scoped['token']) == 'admin'
    with service.repo._reader(read_only=True) as conn:
        assert [tuple(row) for row in conn.execute('SELECT * FROM company_members WHERE actor_id=?', (ADMIN,))] == prior_grants
        assert conn.execute('SELECT scope FROM company_scopes WHERE owner_id=? AND actor_id=?',
                            (OWNER, ADMIN)).fetchone()[0] == 'selected'
    service.set_company_access(ADMIN, other.id, OPERATOR, 'reviewer', 'selected')
    event = service.repo.audit_events('company_access', str(OPERATOR))[-1]
    assert event['details']['actor_id'] == ADMIN and event['details']['owner_id'] == OWNER
    service.archive_business(ADMIN, other.id, True, other.name)
    assert service.archived_businesses(ADMIN)[0].id == other.id
    service.archive_business(ADMIN, other.id, False, other.name)
    assert service.get_business(ADMIN, other.id).owner_id == OWNER


async def test_admin_invite_replay_keeps_operator_storage_and_actual_actor_audit(setup):
    service = configured_service(setup)
    original = grant(service, ADMIN, 'operator')
    assert service.claim_invite(ADMIN, original['token']) == 'admin'
    reviewer = service.repo.create_access_invite(OWNER, 'reviewer', 1,
                                                service.now() + timedelta(hours=1), service.now())
    assert service.claim_invite(ADMIN, reviewer['token']) == 'admin'
    scoped = service.invite_company_member(ADMIN, setup.business.id, 'operator')
    assert service.claim_invite(OPERATOR, scoped['start_parameter'][5:]) == 'operator'
    event = service.repo.audit_events('access_member', str(OPERATOR))[-1]
    invite_event = service.repo.audit_events('access_invite', event['details']['invite_id'])[-1]
    assert invite_event['details']['actor_id'] == ADMIN
    assert invite_event['details']['owner_id'] == OWNER
    with service.repo._reader(read_only=True) as conn:
        assert {row[0] for row in conn.execute('SELECT DISTINCT role FROM access_members')} <= {'operator', 'reviewer'}
        assert {row[0] for row in conn.execute('SELECT DISTINCT owner_id FROM access_members')} == {OWNER}


@pytest.mark.parametrize('next_role', ['reviewer', 'none'])
async def test_downgrade_and_revocation_survive_reconfiguration_and_never_restore_old_approvals(setup, next_role):
    service = configured_service(setup)
    old_invitation = grant(service, ADMIN, 'operator')
    post = await prepare(setup)
    approved = service.approve_post(ADMIN, post.id, post.revision)
    assert approved.approved_by == ADMIN and service.repo.approval_allowed(OWNER, approved)
    assert service.repo.audit_events('post', post.id)[-1]['details']['actor_id'] == ADMIN
    service.repo.admin_set_member_role(OWNER, ADMIN, next_role, service.now(), performed_by=ADMIN)
    assert not service.can_admin(ADMIN)
    assert not service.repo.approval_allowed(OWNER, approved)
    service.repo.configure_admins(OWNER, (ADMIN,))
    assert not service.can_admin(ADMIN)
    with pytest.raises(Forbidden):
        service.require_admin(ADMIN)
    with pytest.raises(Forbidden):
        service.claim_invite(ADMIN, old_invitation['token'])
    events = service.repo.audit_events('access_member', str(ADMIN))
    assert events[-1]['details']['actor_id'] == ADMIN
    service.repo.admin_set_member_role(OWNER, ADMIN, 'operator', service.now(), performed_by=OWNER)
    assert service.can_admin(ADMIN)
    assert not service.repo.approval_allowed(OWNER, approved)
    setup.clock.advance(minutes=2)
    assert not await service.publish_due_once()
    assert not setup.publisher.calls
    for role in ('reviewer', 'none', 'operator'):
        with pytest.raises(InvalidInput):
            service.repo.admin_set_member_role(OWNER, OWNER, role, service.now(), performed_by=ADMIN)


async def test_admin_api_keys_limits_and_audit_use_real_actor_and_revoked_keys_stay_invalid(setup):
    service = configured_service(setup)
    grant(service, ADMIN, 'operator')
    grant(service, OPERATOR, 'operator')
    business_id = setup.business.id
    key = service.repo.issue_api_key(business_id, ADMIN, 'Admin integration', ['read'], 1, service.now())
    assert service.repo.authenticate_api_key(key['token'], 'read', service.now())['actor_id'] == ADMIN
    assert service.repo.audit_events('api_key', key['id'])[-1]['details']['actor_id'] == ADMIN
    service.repo.set_company_ai_limit(business_id, ADMIN, 12, service.now())
    assert service.repo.company_ai_usage(business_id, service.now())['daily_limit'] == 12
    assert service.repo.audit_events('business', business_id)[-1]['details']['actor_id'] == ADMIN
    assert service.repo.list_api_keys(business_id, ADMIN)[0]['id'] == key['id']
    assert key['token'] not in json.dumps(service.repo.list_api_keys(business_id, ADMIN))
    for actor in (OPERATOR, VIEWER, OUTSIDER):
        with pytest.raises(Forbidden):
            service.repo.issue_api_key(business_id, actor, 'Denied', ['read'], 1, service.now())
        with pytest.raises(Forbidden):
            service.repo.set_company_ai_limit(business_id, actor, 20, service.now())
        with pytest.raises(Forbidden):
            service.repo.list_api_keys(business_id, actor)
        with pytest.raises(Forbidden):
            service.repo.revoke_api_key(business_id, actor, key['id'], service.now())
    service.repo.revoke_access_member(OWNER, ADMIN, service.now())
    with pytest.raises(Forbidden):
        service.repo.authenticate_api_key(key['token'], 'read', service.now())
    service.repo.admin_set_member_role(OWNER, ADMIN, 'operator', service.now())
    assert service.can_admin(ADMIN)
    with pytest.raises(Forbidden):
        service.repo.authenticate_api_key(key['token'], 'read', service.now())
    fresh = service.repo.issue_api_key(business_id, ADMIN, 'Fresh integration', ['read'], 1, service.now())
    assert service.repo.authenticate_api_key(fresh['token'], 'read', service.now())['actor_id'] == ADMIN
    service.repo.revoke_api_key(business_id, ADMIN, fresh['id'], service.now())
    assert service.repo.audit_events('api_key', fresh['id'])[-1]['details']['actor_id'] == ADMIN
    with pytest.raises(Forbidden):
        service.repo.authenticate_api_key(fresh['token'], 'read', service.now())


@pytest.mark.parametrize('next_role', ['reviewer', 'none'])
async def test_privileged_repository_writes_reauthorize_the_actual_actor_inside_transaction(setup, next_role):
    service = configured_service(setup)
    grant(service, ADMIN, 'operator')
    grant(service, OPERATOR, 'operator')
    service.repo.admin_set_member_role(OWNER, ADMIN, next_role, service.now(), performed_by=OWNER)
    before = service.repo.list_access(OWNER)
    with service.repo._reader(read_only=True) as conn:
        audit_before = conn.execute('SELECT COUNT(*) FROM audit').fetchone()[0]
        scopes_before = [tuple(row) for row in conn.execute('SELECT * FROM company_members')]
    # Simulate a body that arrived after the request's initial admin authorization was revoked.
    mutations = [
        lambda: service.repo.admin_set_member_role(OWNER, ADMIN, 'operator', service.now(), performed_by=ADMIN),
        lambda: service.repo.create_access_invite(OWNER, 'operator', 1, service.now() + timedelta(hours=1),
                                                 service.now(), actor_id=ADMIN),
        lambda: service.repo.revoke_access_member(OWNER, OPERATOR, service.now(), performed_by=ADMIN),
        lambda: service.repo.set_company_access(OWNER, OPERATOR, setup.business.id, 'none', 'selected',
                                               service.now(), performed_by=ADMIN),
    ]
    for mutate in mutations:
        with pytest.raises(Forbidden):
            mutate()
    assert service.repo.list_access(OWNER) == before
    with service.repo._reader(read_only=True) as conn:
        assert conn.execute('SELECT COUNT(*) FROM audit').fetchone()[0] == audit_before
        assert [tuple(row) for row in conn.execute('SELECT * FROM company_members')] == scopes_before


async def test_self_revocation_and_audit_commit_together(setup):
    service = configured_service(setup)
    grant(service, ADMIN, 'operator')
    with patch.object(service.repo, '_audit', wraps=service.repo._audit) as audit:
        original = audit._mock_wraps

        def fail_final_record(conn, entity, entity_id, action, now, **details):
            if entity == 'access_member' and action == 'role_changed':
                raise RuntimeError('Synthetic audit failure')
            return original(conn, entity, entity_id, action, now, **details)

        audit.side_effect = fail_final_record
        with pytest.raises(RuntimeError, match='Synthetic audit failure'):
            service.repo.admin_set_member_role(OWNER, ADMIN, 'none', service.now(), performed_by=ADMIN)
    assert service.can_admin(ADMIN)  # The failed transaction did not leave a half-recorded revocation.
    service.repo.admin_set_member_role(OWNER, ADMIN, 'none', service.now(), performed_by=ADMIN)
    assert not service.can_admin(ADMIN)
    records = service.repo.audit_events('access_member', str(ADMIN))[-2:]
    assert [record['action'] for record in records] == ['revoked', 'role_changed']
    assert all(record['details']['actor_id'] == ADMIN for record in records)
