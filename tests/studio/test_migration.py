import json

import pytest

from app.ops.backup import backup_data, restore_data, verify_backup
from app.shared.errors import Forbidden
from app.shared.models import Job
from app.storage import Repository
from app.storage.repository import SCHEMA_VERSION
from tests.studio.conftest import OWNER, material, pair, queued


async def test_schema8_migrates_without_changing_existing_business_post_or_revision(studio):
    service, repo = studio.service, studio.repo
    post = service.create_manual_draft(OWNER, studio.business.id, 'Проверенный ручной черновик.', None, 'old-post')
    legacy_job = service.request_preparation(OWNER, studio.business.id, 'Один пост', request_id='legacy-job')
    legacy_json = legacy_job.model_dump(mode='json')
    for field in ('studio_material_ids', 'studio_campaign_id', 'studio_device_id'):
        legacy_json.pop(field)
    with repo._transaction(schema_change=True) as conn:
        for table in ('studio_passports', 'studio_outputs', 'studio_campaigns', 'studio_requests',
                      'studio_materials', 'studio_rate', 'studio_devices', 'studio_pairings'):
            conn.execute('DROP TABLE ' + table)
        conn.execute('UPDATE jobs SET data=? WHERE id=?', (json.dumps(legacy_json), legacy_job.id))
        previous_revisions = [tuple(row) for row in conn.execute('SELECT * FROM post_revisions')]
        conn.execute('PRAGMA user_version=8')
    repo.initialize()
    repo.initialize()
    assert repo.get_business(studio.business.id) == studio.business
    assert repo.get_post(post.id) == post
    assert repo.get_job(legacy_job.id).studio_material_ids == []
    assert Job.model_validate(legacy_json).studio_campaign_id is None
    with repo._reader() as conn:
        assert conn.execute('PRAGMA user_version').fetchone()[0] == SCHEMA_VERSION == 9
        assert [tuple(row) for row in conn.execute('SELECT * FROM post_revisions')] == previous_revisions
        assert conn.execute('PRAGMA foreign_key_check').fetchall() == []
    assert material(studio)['business_id'] == studio.business.id


async def test_restore_never_revives_old_browser_tokens_or_pairing_codes(studio, tmp_path):
    service, repo = studio.service, studio.repo
    linked = pair(studio)
    pending = repo.studio_begin_pairing('Not approved yet', service.now(), client_bucket='another')
    chosen = material(studio)
    requested = queued(studio, selected=chosen)
    source = service.settings.data_dir
    await studio.runtime.close()
    snapshot, destination = tmp_path / 'snapshot', tmp_path / 'restored'
    backup_data(source, snapshot)
    result = restore_data(snapshot, destination)
    restored = Repository(destination / 'backend.sqlite3')
    try:
        assert result['schema_version'] == SCHEMA_VERSION
        assert verify_backup(snapshot)['valid']
        with pytest.raises(Forbidden):
            restored.studio_authenticate(OWNER, linked.token, 'read', service.now())
        for created in (linked.pending, pending):
            with pytest.raises(Forbidden):
                restored.studio_poll_pairing(OWNER, created['pairing_id'], created['poll_secret'], service.now())
        assert restored.studio_materials(OWNER, OWNER, studio.business.id, service.now()) == [chosen]
        assert restored.get_job(requested['job']['id']).status == 'cancelled'
        assert restored.get_business(studio.business.id).publications_paused
        with restored._reader() as conn:
            assert conn.execute('SELECT COUNT(*) FROM studio_pairings').fetchone()[0] == 0
            assert conn.execute('SELECT COUNT(*) FROM studio_devices WHERE revoked_at IS NULL').fetchone()[0] == 0
    finally:
        restored.close()
