"""Offline studio integration fixtures: no model, Telegram or GPU connections."""

from datetime import timedelta
from types import SimpleNamespace

import pytest

from app.config import Settings
from app.core.runtime import build_runtime
from app.shared.errors import ProviderUnavailable
from app.shared.models import TextDraft
from app.studio.service import capture, prepare

OWNER, OPERATOR, REVIEWER = 42, 101, 102


class RecordingAI:
    def __init__(self):
        self.calls = []
        self.fail_on = None
        self.entered = None
        self.release = None
        self.block_on = 1
        self.repeat_text = False

    async def write_post(self, profile, item):
        self.calls.append(item)
        if len(self.calls) == self.block_on and self.entered is not None:
            self.entered.set()
            await self.release.wait()
        if len(self.calls) == self.fail_on:
            raise ProviderUnavailable('Do not expose private provider diagnostics')
        endings = ['Условия применения уточняйте по документации.',
                   'Перед выбором материала изучите техническую документацию.',
                   'Какую задачу вы хотите обсудить с техническим специалистом?']
        ending = endings[0 if self.repeat_text else (len(self.calls) - 1) % 3]
        return TextDraft(text='Стекло толщиной 6 мм подходит для обсуждения проекта. ' + ending,
                         image_brief='Текстовый черновик', used_source_ids=profile.facts[0].source_ids)


@pytest.fixture
async def studio(tmp_path):
    runtime = await build_runtime(Settings(owner_id=OWNER, data_dir=tmp_path / 'data'))
    service = runtime.service
    business = service.create_business(OWNER, 'Тестовое стекло')
    business = service.save_manual_profile(OWNER, business.id, 0,
        description='Компания выпускает стекло толщиной 6 мм.', products=['Листовое стекло'])
    service.confirm_profile(OWNER, business.id, business.profile_version)
    business = service.repo.get_business(business.id)
    ai = RecordingAI()
    service.ai = ai
    try:
        yield SimpleNamespace(runtime=runtime, service=service, repo=service.repo,
                              business=business, ai=ai,
                              source=service.repo.list_sources(business.id)[0])
    finally:
        await runtime.close()


def grant(studio, actor=OPERATOR, role='operator'):
    service = studio.service
    invitation = studio.repo.create_access_invite(OWNER, role, 1,
        service.now() + timedelta(hours=1), service.now())
    service.claim_invite(actor, invitation['token'])


def pair(studio, actor=OWNER):
    service, repo = studio.service, studio.repo
    pending = repo.studio_begin_pairing('Test browser', service.now(), client_bucket=str(actor))
    repo.studio_approve_pairing(OWNER, actor, studio.business.id, pending['code'], service.now())
    approved = repo.studio_poll_pairing(OWNER, pending['pairing_id'], pending['poll_secret'], service.now())
    device = repo.studio_authenticate(OWNER, approved['access_token'], 'read', service.now())
    return SimpleNamespace(pending=pending, approved=approved, device=device, token=approved['access_token'])


def material(studio, *, purpose='own', actor=OWNER, request_id='material-one', device_id=None, **updates):
    value = {'title': 'Характеристики стекла', 'url': 'https://example.com/glass',
             'text': 'Листовое стекло толщиной 6 мм. Условия применения уточняются по документации.',
             'purpose': purpose, 'request_id': request_id, **updates}
    return capture(studio.service, actor, studio.business.id, value, device_id=device_id)


def queued(studio, *, campaign=False, actor=OWNER, device_id=None, request_id='prepare-one', selected=None):
    chosen = selected or material(studio, actor=actor, device_id=device_id)
    body = {'brief': 'Расскажите о применении листового стекла.', 'request_id': request_id}
    body.update({'name': 'Стекло в работе', 'material_ids': [chosen['id']]} if campaign
                else {'material_id': chosen['id']})
    return prepare(studio.service, actor, studio.business.id, body, campaign=campaign, device_id=device_id)
