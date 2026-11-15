import asyncio
import io
import threading

import pytest
from PIL import Image

from app.safety import NoopSafety
from app.shared.errors import SafetyBlocked
from app.shared.models import PostStatus
from tests.studio.conftest import OWNER, material, pair, queued


async def test_real_campaign_renders_four_pngs_and_keeps_three_posts_for_individual_review(studio):
    campaign = queued(studio, campaign=True)
    assert campaign['status'] == 'pending' and campaign['job_id']
    assert await studio.service.prepare_next_job()
    state = studio.repo.studio_campaign(OWNER, OWNER, studio.business.id, campaign['id'], studio.service.now())
    assert state['status'] == 'done', state
    assert len(state['post_ids']) == 3 and len(set(state['post_ids'])) == 3
    assert [item['goal'] for item in state['items']] == ['inform', 'explain', 'engage']
    assert len({item.goal for item in studio.ai.calls}) == 3
    assert len(state['assets']) == 4 and state['exports_error'] is None
    assert [asset['format'] for asset in state['assets']] == ['carousel'] * 3 + ['story']
    for entry in state['assets']:
        asset = studio.repo.get_asset(entry['asset_id'])
        assert asset.business_id == studio.business.id
        with Image.open(io.BytesIO(studio.service.files.read(asset))) as picture:
            assert picture.format == 'PNG'
            assert picture.size == (entry['width'], entry['height'])
    for post_id in state['post_ids']:
        post = studio.repo.get_post(post_id)
        assert post.status == PostStatus.REVIEW and post.approved_revision is None
        assert post.image_asset_id is None and post.scheduled_at is None
        assert post.job_id == state['job_id'] and post.created_by == OWNER
    assert studio.service.ai_usage(OWNER)['used_today'] == 3
    assert studio.service.publisher.sent == []
    again = queued(studio, campaign=True)
    assert again['job_id'] == state['job_id'] and again['post_ids'] == state['post_ids']
    assert not await studio.service.prepare_next_job() and len(studio.ai.calls) == 3


async def test_second_call_failure_preserves_first_post_and_has_no_automatic_retry(studio):
    studio.ai.fail_on = 2
    campaign = queued(studio, campaign=True)
    assert await studio.service.prepare_next_job()
    state = studio.repo.studio_campaign(OWNER, OWNER, studio.business.id, campaign['id'], studio.service.now())
    assert state['status'] == 'partial' and len(state['post_ids']) == 1
    assert state['assets'] == []
    assert 'provider_unavailable' in state['error'] and 'private provider' not in state['error']
    assert queued(studio, campaign=True)['job_id'] == state['job_id']
    assert not await studio.service.prepare_next_job() and len(studio.ai.calls) == 2
    assert studio.repo.get_post(state['post_ids'][0]).status == PostStatus.REVIEW
    assert studio.service.publisher.sent == []


async def test_duplicate_ai_posts_do_not_count_as_a_complete_campaign(studio):
    studio.ai.repeat_text = True
    campaign = queued(studio, campaign=True)
    assert await studio.service.prepare_next_job()
    state = studio.repo.studio_campaign(OWNER, OWNER, studio.business.id, campaign['id'], studio.service.now())
    assert state['status'] == 'partial' and len(state['post_ids']) == 1
    assert 'повторил один текст' in state['error'] and state['assets'] == []
    assert not await studio.service.prepare_next_job() and len(studio.ai.calls) == 2


async def test_cancelled_worker_preserves_first_result_and_does_not_retry(studio):
    studio.ai.entered, studio.ai.release, studio.ai.block_on = asyncio.Event(), asyncio.Event(), 2
    campaign = queued(studio, campaign=True)
    task = asyncio.create_task(studio.service.prepare_next_job())
    await asyncio.wait_for(studio.ai.entered.wait(), 3)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    state = studio.repo.studio_campaign(OWNER, OWNER, studio.business.id, campaign['id'], studio.service.now())
    assert state['status'] == 'partial' and len(state['post_ids']) == 1
    assert not await studio.service.prepare_next_job()
    assert studio.service.ai_usage(OWNER)['running'] == 0


@pytest.mark.parametrize('change', ['device', 'material', 'profile'])
async def test_changed_context_during_provider_await_cannot_save_a_post(studio, change):
    linked = pair(studio)
    chosen = material(studio, device_id=linked.device['id'])
    requested = queued(studio, selected=chosen, device_id=linked.device['id'])
    studio.ai.entered, studio.ai.release = asyncio.Event(), asyncio.Event()
    task = asyncio.create_task(studio.service.prepare_next_job())
    await asyncio.wait_for(studio.ai.entered.wait(), 3)
    if change == 'device':
        studio.repo.studio_revoke_device(OWNER, OWNER, studio.business.id, linked.device['id'], studio.service.now())
    elif change == 'material':
        studio.repo.studio_archive_material(OWNER, OWNER, studio.business.id, chosen['id'], True, studio.service.now())
    else:
        studio.service.save_manual_profile(OWNER, studio.business.id, studio.business.profile_version,
                                           description='Изменённое описание компании.')
    studio.ai.release.set()
    assert await asyncio.wait_for(task, 3)
    assert studio.repo.get_job(requested['job']['id']).status == 'failed'
    assert studio.repo.list_posts(studio.business.id) == []
    assert studio.service.publisher.sent == []


async def test_device_revoked_during_image_moderation_cannot_register_export(studio):
    linked = pair(studio)
    campaign = queued(studio, campaign=True, device_id=linked.device['id'])
    entered, release = threading.Event(), threading.Event()

    class DelayedSafety(NoopSafety):
        def check_image(self, data, mime_type):
            entered.set()
            assert release.wait(5), 'test failed to release image moderation'

    studio.service.safety = DelayedSafety()
    task = asyncio.create_task(studio.service.prepare_next_job())
    assert await asyncio.to_thread(entered.wait, 5)
    studio.repo.studio_revoke_device(OWNER, OWNER, studio.business.id, linked.device['id'], studio.service.now())
    release.set()
    assert await asyncio.wait_for(task, 5)
    state = studio.repo.studio_campaign(OWNER, OWNER, studio.business.id, campaign['id'], studio.service.now())
    assert state['status'] == 'partial' and len(state['post_ids']) == 3 and state['assets'] == []
    with studio.repo._reader() as conn:
        assert conn.execute('SELECT COUNT(*) FROM assets').fetchone()[0] == 0
    assert studio.service.publisher.sent == []


async def test_content_safety_blocks_result_even_for_custom_provider(studio):
    class RejectingSafety(NoopSafety):
        def check_text(self, texts):
            raise SafetyBlocked()

    requested = queued(studio)
    studio.service.safety = RejectingSafety()
    assert await studio.service.prepare_next_job()
    job = studio.repo.get_job(requested['job']['id'])
    assert job.status == 'failed' and 'content_blocked' in job.error
    assert studio.repo.list_posts(studio.business.id) == []


async def test_company_zero_ai_limit_prevents_paid_operation(studio):
    studio.repo.set_company_ai_limit(studio.business.id, OWNER, 0, studio.service.now())
    requested = queued(studio)
    assert await studio.service.prepare_next_job()
    job = studio.repo.get_job(requested['job']['id'])
    assert job.status == 'failed'
    assert not studio.ai.calls and studio.service.ai_usage(OWNER)['used_today'] == 0
    assert studio.repo.list_posts(studio.business.id) == []
