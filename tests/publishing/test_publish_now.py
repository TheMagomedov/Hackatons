"""Immediate delivery keeps explicit approval, versioning and no-double-send rules."""

import asyncio
from datetime import timedelta

import pytest

from app.shared.errors import DeliveryUnknown, SafetyBlocked
from app.shared.models import PostStatus
from tests.test_miniapp import OWNER, signed_data
from tests.test_miniapp_manual import draft, setup_profile, upload
from tests.test_miniapp_manual import manual as manual


async def prepared(ctx, **changes):
    await setup_profile(ctx)
    return await (await draft(ctx, None, **changes)).json()


async def approve_now(ctx, post, *, revision=None, actor=None):
    headers = ({'X-Telegram-Init-Data': signed_data(ctx.now[0], actor=actor)} if actor else {})
    return await ctx.client.post(f"/mini/api/post/{post['id']}/publish-now",
                                 json={'revision': post['revision'] if revision is None else revision},
                                 headers=headers)


async def test_unscheduled_post_publishes_once_and_response_does_not_claim_delivery(manual):
    post = await prepared(manual)
    assert post['scheduled_at'] is None
    result = await approve_now(manual, post)
    assert result.status == 200
    queued = await result.json()
    assert queued['status'] == 'approved'
    assert queued['revision'] == post['revision'] + 1
    assert queued['approved_by'] == OWNER and queued['approved_revision'] == queued['revision']
    assert queued['text'] == post['text'] and queued['image_asset_id'] is None
    assert not manual.publisher.calls
    duplicate = await (await approve_now(manual, post)).json()
    assert duplicate == queued
    assert await manual.service.publish_due_once()
    assert not await manual.service.publish_due_once()
    assert len(manual.publisher.calls) == 1
    repeated = await (await approve_now(manual, post)).json()
    assert repeated['status'] == 'published' and repeated['revision'] == queued['revision']
    assert not await manual.service.publish_due_once()
    revisions = sorted(manual.repo.post_revisions(post['id']), key=lambda value: value.revision)
    assert len(revisions) == 2 and revisions[0].scheduled_at is None


async def test_scheduled_approval_can_be_moved_to_now_with_immutable_history(manual):
    future = manual.now[0] + timedelta(days=1)
    post = await prepared(manual, scheduled_at=future.isoformat())
    manual.service.approve_post(OWNER, post['id'], post['revision'])
    result = await (await approve_now(manual, post)).json()
    assert result['revision'] == 2
    revisions = sorted(manual.repo.post_revisions(post['id']), key=lambda value: value.revision)
    assert revisions[0].scheduled_at == future
    assert revisions[1].scheduled_at == manual.now[0]
    assert await manual.service.publish_due_once()


async def test_concurrent_clicks_create_one_approval_and_one_send(manual):
    post = await prepared(manual)
    responses = await asyncio.gather(*(approve_now(manual, post) for _ in range(6)))
    assert all(response.status == 200 for response in responses)
    results = await asyncio.gather(*(response.json() for response in responses))
    assert {result['revision'] for result in results} == {post['revision'] + 1}
    assert len(manual.repo.post_revisions(post['id'])) == 2
    assert await manual.service.publish_due_once()
    assert not await manual.service.publish_due_once()
    assert len(manual.publisher.calls) == 1


async def test_stale_revision_never_approves_changed_text(manual):
    post = await prepared(manual)
    manual.service.edit_post(OWNER, post['id'], post['revision'], text='Другой текст')
    assert (await approve_now(manual, post)).status == 409
    assert manual.repo.get_post(post['id']).status == PostStatus.REVIEW
    assert not await manual.service.publish_due_once()


@pytest.mark.parametrize('condition', ['paused', 'archived', 'channel', 'profile'])
async def test_changed_or_paused_business_cannot_publish_now(manual, condition):
    post = await prepared(manual)
    if condition == 'paused':
        manual.repo.set_publications_paused(manual.business.id, True, manual.now[0])
    elif condition == 'archived':
        manual.service.archive_business(OWNER, manual.business.id, True, manual.business.name)
    elif condition == 'channel':
        assert (await manual.client.post(manual.prefix + '/channel', json={'value': '-100new-channel'})).ok
    else:
        manual.service.save_manual_profile(OWNER, manual.business.id, 1, description='Новые сведения')
    assert (await approve_now(manual, post)).status == 409
    assert not manual.publisher.calls


async def test_reviewer_and_stranger_cannot_publish(manual):
    post = await prepared(manual)
    invite = manual.repo.create_access_invite(OWNER, 'reviewer', 1,
                                            manual.now[0] + timedelta(hours=1), manual.now[0])
    manual.service.claim_invite(5001, invite['token'])
    assert (await approve_now(manual, post, actor=5001)).status == 403
    assert (await approve_now(manual, post, actor=5002)).status == 403
    assert manual.repo.get_post(post['id']).approved_revision is None


async def test_repeat_unknown_delivery_never_sends_again(manual):
    post = await prepared(manual)
    assert (await approve_now(manual, post)).status == 200
    manual.publisher.error = DeliveryUnknown('test uncertain delivery')
    assert await manual.service.publish_due_once()
    assert manual.repo.get_post(post['id']).status == PostStatus.DELIVERY_UNKNOWN
    result = await (await approve_now(manual, post)).json()
    assert result['status'] == 'delivery_unknown'
    assert not await manual.service.publish_due_once()
    assert len(manual.publisher.calls) == 1


async def test_final_moderation_still_blocks_immediate_send(manual):
    post = await prepared(manual)
    assert (await approve_now(manual, post)).status == 200

    class Deny:
        def check_text(self, texts):
            raise SafetyBlocked()

    manual.service.safety = Deny()
    assert await manual.service.publish_due_once()
    assert manual.repo.get_post(post['id']).status == PostStatus.FAILED
    assert not manual.publisher.calls
    assert (await (await approve_now(manual, post)).json())['status'] == 'failed'


async def test_missing_image_is_rejected_before_approval(manual):
    await setup_profile(manual)
    asset = await (await upload(manual)).json()
    post = await (await draft(manual, asset['id'])).json()
    # Work only in the test-owned temp directory; no production files are involved.
    (manual.service.files.root / (asset['id'] + '.blob')).unlink()
    assert (await approve_now(manual, post)).status in {400, 404}
    assert manual.repo.get_post(post['id']).approved_revision is None


async def test_immediate_approval_rolls_back_when_audit_fails(manual, monkeypatch):
    post = await prepared(manual)
    original = manual.repo._audit

    def fail(conn, entity_type, entity_id, action, now, **details):
        if action == 'publish_now_approved':
            raise RuntimeError('test write interruption')
        return original(conn, entity_type, entity_id, action, now, **details)

    monkeypatch.setattr(manual.repo, '_audit', fail)
    with pytest.raises(RuntimeError):
        manual.service.publish_post_now(OWNER, post['id'], post['revision'])
    current = manual.repo.get_post(post['id'])
    assert current.revision == post['revision'] and current.status == PostStatus.REVIEW
    assert current.scheduled_at is None and len(manual.repo.post_revisions(post['id'])) == 1


async def test_revocation_between_content_check_and_transaction_is_denied(manual, monkeypatch):
    post = await prepared(manual)
    actor = 5003
    invite = manual.repo.create_access_invite(OWNER, 'operator', 1,
                                            manual.now[0] + timedelta(hours=1), manual.now[0])
    manual.service.claim_invite(actor, invite['token'])
    original = manual.repo.approve_post_now

    def revoked(*args, **kwargs):
        manual.repo.revoke_access_member(OWNER, actor, manual.now[0])
        return original(*args, **kwargs)

    monkeypatch.setattr(manual.repo, 'approve_post_now', revoked)
    assert (await approve_now(manual, post, actor=actor)).status == 403
    assert manual.repo.get_post(post['id']).approved_revision is None
