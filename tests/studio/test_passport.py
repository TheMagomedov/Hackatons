import json

import pytest

from app.shared.errors import Conflict, InvalidInput
from app.studio.models import ReviewInput
from app.studio.service import build_passport
from tests.studio.conftest import OWNER, material, queued


async def prepared_passport(studio, *, purpose='own'):
    request = queued(studio, selected=material(studio, purpose=purpose))
    assert await studio.service.prepare_next_job()
    post = studio.service.get_job_posts(OWNER, request['job']['id'])[0]
    passport = await build_passport(studio.service, OWNER, studio.business.id, post.id, post.revision)
    return post, passport


def review(studio, post, claim, evidence, *, status='confirmed', revision=None):
    return studio.repo.studio_review_claim(OWNER, OWNER, studio.business.id, post.id, claim['id'],
        ReviewInput(revision=revision or post.revision, status=status, evidence_id=evidence['id'],
                    comment='Сверено с исходным материалом вручную.'), studio.service.now())


async def test_passport_suggests_snapshots_but_only_explicit_human_action_confirms(studio):
    post, passport = await prepared_passport(studio)
    assert passport['revision'] == post.revision
    assert all(claim['status'] == 'unreviewed' and claim['reviewed_by'] is None for claim in passport['claims'])
    claim = passport['claims'][0]
    evidence = next(e for e in claim['evidence'] if e['source_type'] == 'material')
    assert evidence['eligible'] and '6 мм' in evidence['excerpt']
    assert evidence['source_digest'] and evidence['captured_at']
    changed = review(studio, post, claim, evidence)
    current = changed['claims'][0]
    assert current['status'] == 'confirmed' and current['reviewed_by'] == OWNER
    assert current['selected_evidence_id'] == evidence['id']
    assert studio.repo.get_post(post.id).approved_revision is None
    assert await build_passport(studio.service, OWNER, studio.business.id, post.id, post.revision) == changed


@pytest.mark.parametrize('purpose', ['idea', 'competitor'])
async def test_other_material_cannot_confirm_our_company_claim(studio, purpose):
    post, passport = await prepared_passport(studio, purpose=purpose)
    claim = passport['claims'][0]
    candidate = next(e for e in claim['evidence'] if e['source_type'] == 'material')
    assert not candidate['eligible']
    with pytest.raises(InvalidInput):
        review(studio, post, claim, candidate)
    assert studio.repo.studio_get_passport(OWNER, OWNER, studio.business.id, post.id,
                                          studio.service.now())['claims'][0]['status'] == 'unreviewed'


async def test_revision_change_never_inherits_prior_human_verification(studio):
    post, passport = await prepared_passport(studio)
    claim = passport['claims'][0]
    own = next(e for e in claim['evidence'] if e['source_type'] == 'material')
    review(studio, post, claim, own)
    updated = studio.service.edit_post(OWNER, post.id, post.revision,
                                      text='Стекло толщиной 8 мм. Проверьте сведения по документации.')
    assert updated.revision == post.revision + 1
    assert studio.repo.studio_get_passport(OWNER, OWNER, studio.business.id, post.id, studio.service.now()) is None
    with pytest.raises(Conflict):
        review(studio, post, claim, own)
    fresh = await build_passport(studio.service, OWNER, studio.business.id, updated.id, updated.revision)
    assert fresh['revision'] == updated.revision
    assert all(c['status'] == 'unreviewed' for c in fresh['claims'])
    assert fresh['claims'][0]['id'] != claim['id']
    with studio.repo._reader() as conn:
        old = json.loads(conn.execute('SELECT data FROM studio_passports WHERE post_id=? AND revision=?',
                                      (post.id, post.revision)).fetchone()[0])
        assert old['claims'][0]['status'] == 'confirmed'


@pytest.mark.parametrize('change', ['source', 'archive_material'])
async def test_changed_or_archived_evidence_is_not_eligible_for_new_confirmation(studio, change):
    post, passport = await prepared_passport(studio)
    claim = passport['claims'][0]
    if change == 'source':
        candidate = next(e for e in claim['evidence'] if e['source_type'] == 'source')
        with studio.repo._transaction() as conn:
            row = conn.execute('SELECT data FROM sources WHERE id=?', (candidate['source_id'],)).fetchone()
            data = json.loads(row[0])
            data['text'] = 'Новые сведения без старой характеристики.'
            conn.execute('UPDATE sources SET data=? WHERE id=?', (json.dumps(data), candidate['source_id']))
    else:
        candidate = next(e for e in claim['evidence'] if e['source_type'] == 'material')
        studio.repo.studio_archive_material(OWNER, OWNER, studio.business.id, candidate['source_id'],
                                            True, studio.service.now())
    with pytest.raises(Conflict):
        review(studio, post, claim, candidate)
