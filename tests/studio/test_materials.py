import pytest
from pydantic import ValidationError

from app.shared.errors import Conflict, Forbidden, NotFound
from app.studio.models import CaptureInput
from app.studio.service import prepare
from tests.studio.conftest import OWNER, REVIEWER, grant, material, queued


async def test_capture_deduplicates_and_cannot_overwrite_existing_action(studio):
    initial = material(studio)
    assert material(studio) == initial
    assert material(studio, request_id='another-click')['id'] == initial['id']
    with pytest.raises(Conflict):
        material(studio, text='Изменённый материал с тем же ключом.')
    archived = studio.repo.studio_archive_material(OWNER, OWNER, studio.business.id,
                                                   initial['id'], True, studio.service.now())
    assert archived['archived'] and archived['text'] == initial['text']
    with pytest.raises(Conflict):
        queued(studio, selected=initial)
    assert studio.repo.studio_materials(OWNER, OWNER, studio.business.id, studio.service.now()) == []
    assert len(studio.repo.studio_materials(OWNER, OWNER, studio.business.id, studio.service.now(), archived=True)) == 1
    # Captured fragments never become trusted business sources implicitly.
    assert len(studio.repo.list_sources(studio.business.id)) == 1


async def test_material_id_cannot_cross_tenant_and_reviewer_cannot_mutate(studio):
    captured = material(studio)
    other = studio.service.create_business(OWNER, 'Other')
    with pytest.raises(NotFound):
        studio.repo.studio_get_materials(OWNER, OWNER, other.id, [captured['id']], studio.service.now())
    grant(studio, REVIEWER, 'reviewer')
    assert studio.repo.studio_materials(OWNER, REVIEWER, studio.business.id, studio.service.now()) == [captured]
    with pytest.raises(Forbidden):
        material(studio, actor=REVIEWER)
    with pytest.raises(Forbidden):
        queued(studio, actor=REVIEWER, selected=captured)


async def test_manual_own_material_does_not_require_a_fabricated_url(studio):
    captured = material(studio, url='')
    assert captured['url'] == ''
    with pytest.raises(ValidationError):
        material(studio, purpose='competitor', url='', request_id='competitor')


@pytest.mark.parametrize('url', ['file:///etc/passwd', 'https://user:pass@example.com/',
    'http://127.0.0.1/', 'http://192.168.0.1/', 'https://[::1]/', 'http://localhost/',
    'https://host.local/', 'javascript:alert(1)', 'https://example.com:444/', 'https://example.com/\nprivate'])
def test_capture_rejects_unsafe_url_shapes(url):
    with pytest.raises(ValidationError):
        CaptureInput(title='Example', url=url, text='Selected text', request_id='click')


async def test_campaign_honors_post_count_and_pending_job_limit(studio):
    chosen = material(studio)
    studio.service.settings = studio.service.settings.model_copy(update={'max_posts_per_job': 2})
    with pytest.raises(Conflict, match='MAX_POSTS_PER_JOB'):
        queued(studio, campaign=True, selected=chosen)
    assert studio.repo.list_jobs(studio.business.id) == []
    studio.service.settings = studio.service.settings.model_copy(update={'max_pending_jobs': 1})
    first = queued(studio, selected=chosen)
    assert queued(studio, selected=chosen)['job']['id'] == first['job']['id']
    with pytest.raises(Conflict, match='Лимит'):
        prepare(studio.service, OWNER, studio.business.id,
                {'material_id': chosen['id'], 'brief': 'Второе задание', 'request_id': 'another'})
