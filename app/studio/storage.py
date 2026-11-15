"""Transactional, tenant-scoped studio storage. No provider or network calls."""

import hashlib
import hmac
import json
import re
import secrets
from datetime import timedelta
from uuid import uuid4

from app.shared.errors import Conflict, Forbidden, InvalidInput, NotFound, RateLimited
from app.shared.models import Job, PostStatus, PostView
from app.storage.access import stamp

SCOPES = ['read', 'capture', 'prepare']


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


class StudioRepository:
    @staticmethod
    def initialize_studio(conn):
        statements = [
            'CREATE TABLE IF NOT EXISTS studio_pairings (id TEXT PRIMARY KEY,code TEXT NOT NULL UNIQUE,secret_hash TEXT NOT NULL,'
            'name TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,actor_id INTEGER,business_id TEXT,'
            'device_id TEXT,last_poll TEXT)',
            'CREATE TABLE IF NOT EXISTS studio_devices (id TEXT PRIMARY KEY,owner_id INTEGER NOT NULL,actor_id INTEGER NOT NULL,'
            'business_id TEXT NOT NULL REFERENCES businesses(id),name TEXT NOT NULL,token_hash TEXT UNIQUE,'
            'created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT,last_used_at TEXT,issued_sequence INTEGER NOT NULL)',
            'CREATE INDEX IF NOT EXISTS studio_devices_company ON studio_devices(business_id,actor_id)',
            'CREATE TABLE IF NOT EXISTS studio_rate (bucket TEXT NOT NULL,window TEXT NOT NULL,count INTEGER NOT NULL,'
            'PRIMARY KEY(bucket,window))',
            'CREATE TABLE IF NOT EXISTS studio_materials (id TEXT PRIMARY KEY,business_id TEXT NOT NULL REFERENCES businesses(id),'
            'content_hash TEXT NOT NULL,created_at TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL)',
            'CREATE INDEX IF NOT EXISTS studio_materials_company ON studio_materials(business_id,created_at)',
            'CREATE TABLE IF NOT EXISTS studio_requests (business_id TEXT NOT NULL REFERENCES businesses(id),actor_id INTEGER NOT NULL,'
            'kind TEXT NOT NULL,request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,target_id TEXT NOT NULL,'
            'PRIMARY KEY(business_id,actor_id,kind,request_id))',
            'CREATE TABLE IF NOT EXISTS studio_campaigns (id TEXT PRIMARY KEY,business_id TEXT NOT NULL REFERENCES businesses(id),'
            'job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),created_at TEXT NOT NULL,data TEXT NOT NULL)',
            'CREATE TABLE IF NOT EXISTS studio_outputs (job_id TEXT NOT NULL REFERENCES jobs(id),position INTEGER NOT NULL,'
            'post_id TEXT NOT NULL UNIQUE REFERENCES posts(id),source_snapshot TEXT NOT NULL,'
            'PRIMARY KEY(job_id,position))',
            'CREATE TABLE IF NOT EXISTS studio_passports (post_id TEXT NOT NULL REFERENCES posts(id),revision INTEGER NOT NULL,'
            'business_id TEXT NOT NULL REFERENCES businesses(id),data TEXT NOT NULL,PRIMARY KEY(post_id,revision))',
        ]
        for statement in statements:
            conn.execute(statement)

    def _studio_access(self, conn, owner, actor, business_id, *, write=False, device_id=None, now=None):
        business = self._business(conn, business_id)
        if business.owner_id != owner:
            raise Forbidden('Материал относится к другой компании.')
        role = self._business_role(conn, owner, actor, business_id)
        if role is None or (write and role not in {'owner', 'admin', 'operator'}):
            raise Forbidden('Нет действующих прав на это действие в компании.')
        if business.archived:
            raise Conflict('Компания в архиве.')
        if device_id is not None:
            device = conn.execute('SELECT * FROM studio_devices WHERE id=?', (device_id,)).fetchone()
            self._studio_device_valid(conn, device, owner, now)
            if device['actor_id'] != actor or device['business_id'] != business_id:
                raise Forbidden('Устройство подключено к другой компании.')
        return business

    def _studio_device_valid(self, conn, row, owner, now):
        if (row is None or row['owner_id'] != owner or row['revoked_at']
                or row['expires_at'] <= stamp(now)):
            raise Forbidden('Подключение расширения истекло или отозвано. Подключитесь заново.')
        business = self._business(conn, row['business_id'])
        if (business.owner_id != owner or business.archived
                or not self._may_operate(conn, owner, row['actor_id'], business.id)):
            raise Forbidden('Доступ участника или компании отозван.')
        cutoff = self._revocation_sequence(conn, row['actor_id']) or 0
        company_cutoff = conn.execute(
            "SELECT MAX(id) FROM audit WHERE entity_type='company_access' AND entity_id=?",
            (str(row['actor_id']),),
        ).fetchone()[0] or 0
        if max(cutoff, company_cutoff) > row['issued_sequence']:
            raise Forbidden('Права участника изменились. Подключите расширение заново.')
        return business

    @staticmethod
    def _studio_rate(conn, bucket, now, maximum):
        minute = now.replace(second=0, microsecond=0)
        conn.execute('DELETE FROM studio_rate WHERE window<?', (stamp(minute - timedelta(minutes=2)),))
        row = conn.execute('SELECT count FROM studio_rate WHERE bucket=? AND window=?',
                           (bucket, stamp(minute))).fetchone()
        if row and row['count'] >= maximum:
            raise RateLimited('Слишком много запросов. Подождите минуту.')
        conn.execute('INSERT INTO studio_rate VALUES(?,?,1) ON CONFLICT(bucket,window) '
                     'DO UPDATE SET count=count+1', (bucket, stamp(minute)))

    def studio_begin_pairing(self, name, now, *, client_bucket='anonymous'):
        with self._transaction() as conn:
            conn.execute('DELETE FROM studio_pairings WHERE expires_at<?', (stamp(now),))
            self._studio_rate(conn, 'pairing-global', now, 30)
            self._studio_rate(conn, 'pairing-client:' + client_bucket, now, 5)
            if conn.execute('SELECT count(*) FROM studio_pairings').fetchone()[0] >= 100:
                raise RateLimited('Слишком много незавершённых подключений. Повторите позже.')
            pairing_id, secret = str(uuid4()), secrets.token_urlsafe(32)
            alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
            code = ''.join(secrets.choice(alphabet) for _ in range(8))
            expires = now + timedelta(minutes=10)
            conn.execute('INSERT INTO studio_pairings VALUES(?,?,?,?,?,?,NULL,NULL,NULL,NULL)',
                         (pairing_id, code, digest(secret), name, stamp(now), stamp(expires)))
            return {'pairing_id': pairing_id, 'code': code[:4] + '-' + code[4:], 'poll_secret': secret,
                    'expires_at': stamp(expires), 'poll_after': 3, 'approval_url': None}

    def studio_approve_pairing(self, owner, actor, business_id, code, now):
        code = re.sub(r'[\s-]', '', code).upper()
        with self._transaction() as conn:
            business = self._studio_access(conn, owner, actor, business_id, write=True)
            self._studio_rate(conn, 'pair-approve:' + str(actor), now, 10)
            row = conn.execute('SELECT * FROM studio_pairings WHERE code=? AND expires_at>?',
                               (code, stamp(now))).fetchone()
            if row is None:
                raise NotFound('Код не найден или истёк. Создайте новое подключение в расширении.')
            if row['actor_id'] is not None:
                if row['actor_id'] == actor and row['business_id'] == business_id:
                    return {'approved': True, 'device_name': row['name'],
                            'company': {'id': business.id, 'name': business.name}}
                raise Conflict('Код уже использован для другого подключения.')
            count = conn.execute('SELECT count(*) FROM studio_devices WHERE actor_id=? AND business_id=? '
                                 'AND revoked_at IS NULL AND expires_at>?',
                                 (actor, business_id, stamp(now))).fetchone()[0]
            if count >= 10:
                raise Conflict('Уже подключено 10 устройств. Отзовите ненужное.')
            device_id = str(uuid4())
            self._audit(conn, 'studio_device', device_id, 'approved', now,
                        actor_id=actor, business_id=business_id)
            sequence = conn.execute('SELECT MAX(id) FROM audit').fetchone()[0] or 0
            conn.execute('INSERT INTO studio_devices VALUES(?,?,?,?,?,NULL,?,?,NULL,NULL,?)',
                         (device_id, owner, actor, business_id, row['name'], stamp(now),
                          stamp(now + timedelta(hours=24)), sequence))
            conn.execute('UPDATE studio_pairings SET actor_id=?,business_id=?,device_id=? WHERE id=?',
                         (actor, business_id, device_id, row['id']))
            return {'approved': True, 'device_name': row['name'],
                    'company': {'id': business.id, 'name': business.name}}

    def studio_poll_pairing(self, owner, pairing_id, secret, now):
        with self._transaction() as conn:
            row = conn.execute('SELECT * FROM studio_pairings WHERE id=?', (pairing_id,)).fetchone()
            if (row is None or row['expires_at'] <= stamp(now)
                    or not hmac.compare_digest(row['secret_hash'], digest(secret))):
                raise Forbidden('Подключение недействительно или истекло. Получите новый код.')
            self._studio_rate(conn, 'pair-poll:' + pairing_id, now, 25)
            if row['actor_id'] is None:
                return {'status': 'pending', 'poll_after': 3}
            device = conn.execute('SELECT * FROM studio_devices WHERE id=?', (row['device_id'],)).fetchone()
            business = self._studio_device_valid(conn, device, owner, now)
            # Deterministic for a verified, high-entropy polling secret: a lost final
            # response is replayable until pairing expiry, without storing raw tokens.
            token = 'stx_' + digest('studio-session-v1:' + pairing_id + ':' + secret)
            conn.execute('UPDATE studio_devices SET token_hash=? WHERE id=?', (digest(token), device['id']))
            return {'status': 'approved', 'access_token': token, 'expires_at': device['expires_at'],
                    'scopes': list(SCOPES), 'company': {'id': business.id, 'name': business.name}}

    def studio_authenticate(self, owner, token, scope, now):
        if scope not in SCOPES or not isinstance(token, str) or re.fullmatch(r'stx_[0-9a-f]{64}', token) is None:
            raise Forbidden('Расширение не подключено или не имеет нужного права.')
        with self._transaction() as conn:
            row = conn.execute('SELECT * FROM studio_devices WHERE token_hash=?', (digest(token),)).fetchone()
            business = self._studio_device_valid(conn, row, owner, now)
            self._studio_rate(conn, 'device:' + row['id'], now, 60)
            conn.execute('UPDATE studio_devices SET last_used_at=? WHERE id=?', (stamp(now), row['id']))
            return {'id': row['id'], 'actor_id': row['actor_id'], 'business_id': business.id,
                    'company': {'id': business.id, 'name': business.name}, 'expires_at': row['expires_at'],
                    'scopes': list(SCOPES)}

    def studio_devices(self, owner, actor, business_id, now):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id)
            admin = self._access_role(conn, owner, actor) in {'owner', 'admin'}
            rows = conn.execute('SELECT * FROM studio_devices WHERE business_id=? ORDER BY created_at DESC LIMIT 100',
                                (business_id,))
            fields = ('id', 'name', 'business_id', 'actor_id', 'created_at', 'expires_at', 'revoked_at', 'last_used_at')
            return [{key: row[key] for key in fields} for row in rows if admin or row['actor_id'] == actor]

    def studio_revoke_device(self, owner, actor, business_id, device_id, now):
        with self._transaction() as conn:
            self._studio_access(conn, owner, actor, business_id, write=True)
            row = conn.execute('SELECT * FROM studio_devices WHERE id=? AND business_id=?',
                               (device_id, business_id)).fetchone()
            if row is None:
                raise NotFound('Подключение не найдено.')
            if row['actor_id'] != actor and self._access_role(conn, owner, actor) not in {'owner', 'admin'}:
                raise Forbidden('Можно отключить только своё устройство.')
            conn.execute('UPDATE studio_devices SET revoked_at=? WHERE id=?', (stamp(now), device_id))
            self._audit(conn, 'studio_device', device_id, 'revoked', now, actor_id=actor, business_id=business_id)

    @staticmethod
    def _studio_request(conn, business_id, actor, kind, request_id, payload):
        value = digest(encoded(payload))
        row = conn.execute('SELECT * FROM studio_requests WHERE business_id=? AND actor_id=? AND kind=? AND request_id=?',
                           (business_id, actor, kind, request_id)).fetchone()
        if row and not hmac.compare_digest(row['payload_hash'], value):
            raise Conflict('Этот request_id уже использован для другого действия.')
        return value, row['target_id'] if row else None

    @staticmethod
    def _studio_record_request(conn, business_id, actor, kind, request_id, payload_hash, target):
        conn.execute('INSERT INTO studio_requests VALUES(?,?,?,?,?,?)',
                     (business_id, actor, kind, request_id, payload_hash, target))

    @staticmethod
    def _studio_material(conn, business_id, material_id, *, active=False):
        row = conn.execute('SELECT * FROM studio_materials WHERE id=? AND business_id=?',
                           (material_id, business_id)).fetchone()
        if row is None:
            raise NotFound('Материал не найден в выбранной компании.')
        if active and row['archived']:
            raise Conflict('Материал находится в архиве.')
        return json.loads(row['data'])

    def studio_capture(self, owner, actor, business_id, body, now, *, device_id=None):
        data = body.model_dump(mode='json')
        request_id = data.pop('request_id')
        if device_id:
            request_id = digest(device_id + ':' + request_id)
        with self._transaction() as conn:
            self._studio_access(conn, owner, actor, business_id, write=True, device_id=device_id, now=now)
            payload_hash, duplicate = self._studio_request(conn, business_id, actor, 'capture', request_id, data)
            if duplicate:
                return self._studio_material(conn, business_id, duplicate)
            content_hash = digest(encoded({key: data[key] for key in ('url', 'title', 'text', 'purpose')}))
            same = conn.execute('SELECT id FROM studio_materials WHERE business_id=? AND content_hash=? AND archived=0',
                                (business_id, content_hash)).fetchone()
            if same:
                material = self._studio_material(conn, business_id, same['id'])
            else:
                if conn.execute('SELECT count(*) FROM studio_materials WHERE business_id=?', (business_id,)).fetchone()[0] >= 500:
                    raise Conflict('Лимит входящих материалов компании — 500.')
                material = {**data, 'id': str(uuid4()), 'business_id': business_id,
                            'created_at': stamp(now), 'captured_at': data['captured_at'] or stamp(now),
                            'created_by': actor, 'archived': False}
                conn.execute('INSERT INTO studio_materials VALUES(?,?,?,?,0,?)',
                             (material['id'], business_id, content_hash, stamp(now), encoded(material)))
                self._audit(conn, 'studio_material', material['id'], 'captured', now,
                            business_id=business_id, actor_id=actor, purpose=body.purpose)
            self._studio_record_request(conn, business_id, actor, 'capture', request_id, payload_hash, material['id'])
            return material

    def studio_materials(self, owner, actor, business_id, now, *, archived=False, device_id=None):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id, device_id=device_id, now=now)
            return [json.loads(row['data']) for row in conn.execute(
                'SELECT data FROM studio_materials WHERE business_id=? AND archived=? ORDER BY created_at DESC,id DESC LIMIT 500',
                (business_id, int(archived)),
            )]

    def studio_get_materials(self, owner, actor, business_id, ids, now, *, device_id=None):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id, device_id=device_id, now=now)
            return [self._studio_material(conn, business_id, key, active=True) for key in ids]

    def studio_archive_material(self, owner, actor, business_id, material_id, archived, now):
        with self._transaction() as conn:
            self._studio_access(conn, owner, actor, business_id, write=True)
            material = self._studio_material(conn, business_id, material_id)
            material['archived'] = archived
            conn.execute('UPDATE studio_materials SET archived=?,data=? WHERE id=?',
                         (int(archived), encoded(material), material_id))
            self._audit(conn, 'studio_material', material_id, 'archived' if archived else 'restored', now,
                        business_id=business_id, actor_id=actor)
            return material

    def studio_enqueue(self, owner, actor, business_id, body, now, *, campaign=False, device_id=None,
                       max_pending=5, max_per_day=10):
        data = body.model_dump(mode='json')
        request_id = data.pop('request_id')
        if device_id:
            request_id = digest(device_id + ':' + request_id)
        kind = 'studio_campaign' if campaign else 'studio_post'
        ids = data['material_ids'] if campaign else [data['material_id']]
        with self._transaction() as conn:
            business = self._studio_access(conn, owner, actor, business_id, write=True, device_id=device_id, now=now)
            payload_hash, duplicate = self._studio_request(conn, business_id, actor, kind, request_id, data)
            if duplicate:
                job = self._job(conn, duplicate)
                return self._studio_campaign(conn, business_id, job.studio_campaign_id) if campaign else job
            if not business.profile_confirmed or business.profile is None:
                raise Conflict('Заполните и подтвердите профиль компании перед подготовкой.')
            for material_id in ids:
                self._studio_material(conn, business_id, material_id, active=True)
            if not self._has_job_capacity(conn, business, now, max_pending, max_per_day):
                raise Conflict('Лимит очереди или заданий за сутки исчерпан.')
            if campaign and conn.execute('SELECT count(*) FROM studio_campaigns WHERE business_id=?',
                                         (business_id,)).fetchone()[0] >= 200:
                raise Conflict('Лимит контент-кампаний — 200 на компанию.')
            campaign_id = str(uuid4()) if campaign else None
            job = Job(id=str(uuid4()), business_id=business_id, kind=kind, requested_by=actor,
                      profile_version=business.profile_version, request=data['brief'], status='pending',
                      dedup_key=f'{kind}:{actor}:{request_id}', created_at=now, updated_at=now,
                      total=3 if campaign else 1, studio_material_ids=ids,
                      studio_campaign_id=campaign_id, studio_device_id=device_id)
            conn.execute('INSERT INTO jobs(id,business_id,dedup_key,status,created_at,data) VALUES(?,?,?,?,?,?)',
                         (job.id, business_id, job.dedup_key, job.status, stamp(now), job.model_dump_json()))
            if campaign:
                value = {'id': campaign_id, 'business_id': business_id, 'name': data['name'],
                         'brief': data['brief'], 'material_ids': ids, 'job_id': job.id,
                         'created_at': stamp(now), 'assets': [], 'exports_error': None}
                conn.execute('INSERT INTO studio_campaigns VALUES(?,?,?,?,?)',
                             (campaign_id, business_id, job.id, stamp(now), encoded(value)))
            self._studio_record_request(conn, business_id, actor, kind, request_id, payload_hash, job.id)
            self._audit(conn, 'job', job.id, 'queued', now, actor_id=actor, business_id=business_id, kind=kind)
            return self._studio_campaign(conn, business_id, campaign_id) if campaign else job

    def _studio_campaign(self, conn, business_id, campaign_id):
        row = conn.execute('SELECT data FROM studio_campaigns WHERE id=? AND business_id=?',
                           (campaign_id, business_id)).fetchone()
        if row is None:
            raise NotFound('Контент-кампания не найдена.')
        value = json.loads(row['data'])
        job = self._job(conn, value['job_id'])
        outputs = {row['position']: row['post_id'] for row in conn.execute(
            'SELECT position,post_id FROM studio_outputs WHERE job_id=?', (job.id,))}
        status = 'partial' if job.status == 'failed' and outputs else job.status
        value.update(status=status, updated_at=stamp(job.updated_at or job.created_at), error=job.error,
                     post_ids=[outputs[i] for i in sorted(outputs)],
                     items=[{'index': i, 'goal': goal, 'post_id': outputs.get(i),
                             'status': 'done' if i in outputs else ('failed' if job.status == 'failed' else job.status)}
                            for i, goal in enumerate(('inform', 'explain', 'engage'))])
        return value

    def studio_campaigns(self, owner, actor, business_id, now, *, device_id=None):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id, device_id=device_id, now=now)
            return [self._studio_campaign(conn, business_id, row['id']) for row in conn.execute(
                'SELECT id FROM studio_campaigns WHERE business_id=? ORDER BY created_at DESC,id DESC LIMIT 200',
                (business_id,))]

    def studio_campaign(self, owner, actor, business_id, campaign_id, now, *, device_id=None):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id, device_id=device_id, now=now)
            return self._studio_campaign(conn, business_id, campaign_id)

    def studio_job(self, owner, actor, business_id, job_id, now, *, device_id=None):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id, device_id=device_id, now=now)
            job = self._job(conn, job_id)
            if job.business_id != business_id:
                raise NotFound('Задание не найдено в выбранной компании.')
            return {'job': job.model_dump(mode='json'), 'post_ids': [row['post_id'] for row in conn.execute(
                "SELECT id AS post_id FROM posts WHERE business_id=? AND json_extract(data,'$.job_id')=? ORDER BY rowid",
                (business_id, job.id))]}

    def studio_save_output(self, owner, actor, job_id, position, draft, snapshots, now, *, expected_channel_id):
        with self._transaction() as conn:
            job = self._job(conn, job_id)
            business = self._studio_access(conn, owner, actor, job.business_id, write=True,
                                          device_id=job.studio_device_id, now=now)
            if (job.requested_by != actor or job.status != 'running' or position not in range(job.total)
                    or job.kind not in {'studio_post', 'studio_campaign'}):
                raise Conflict('Задание больше не выполняется или исполнитель изменился.')
            if (not business.profile_confirmed or business.profile_version != job.profile_version
                    or business.channel_id != expected_channel_id):
                raise Conflict('Профиль или канал изменились. Сохранённые ранее черновики доступны в постах.')
            for material_id in job.studio_material_ids:
                self._studio_material(conn, business.id, material_id, active=True)
            existing = conn.execute('SELECT post_id FROM studio_outputs WHERE job_id=? AND position=?',
                                    (job_id, position)).fetchone()
            if existing:
                return self._post(conn, existing['post_id'])
            values = self._validate_post_data(conn, business, draft)
            if values['image_asset_id'] is not None:
                raise InvalidInput('Этот этап сохраняет текстовый черновик.')
            post = PostView(id=str(uuid4()), business_id=business.id, revision=1, status=PostStatus.REVIEW,
                            created_at=now, updated_at=now, job_id=job.id, content_origin='generated',
                            created_by=actor, **values)
            conn.execute('INSERT INTO posts(id,business_id,revision,status,scheduled_at,channel_id,image_asset_id,data) '
                         'VALUES(?,?,1,?,NULL,?,NULL,?)',
                         (post.id, business.id, post.status.value, post.channel_id, post.model_dump_json()))
            conn.execute('INSERT INTO post_revisions VALUES(?,1,?,?)', (post.id, post.model_dump_json(), stamp(now)))
            conn.execute('INSERT INTO studio_outputs VALUES(?,?,?,?)', (job.id, position, post.id, encoded(snapshots)))
            updated = job.model_copy(update={'processed': position + 1, 'stage': 'text', 'updated_at': now})
            conn.execute('UPDATE jobs SET data=? WHERE id=?', (updated.model_dump_json(), job.id))
            self._audit(conn, 'post', post.id, 'created', now, actor_id=actor, business_id=business.id,
                        job_id=job.id, revision=1, studio_position=position)
            return post

    def studio_finish_job(self, owner, actor, job_id, now):
        with self._transaction() as conn:
            job = self._job(conn, job_id)
            business = self._studio_access(conn, owner, actor, job.business_id, write=True,
                                           device_id=job.studio_device_id, now=now)
            if job.status != 'running' or job.requested_by != actor:
                raise Conflict('Задание уже завершено.')
            if not business.profile_confirmed or business.profile_version != job.profile_version:
                raise Conflict('Профиль изменился во время подготовки.')
            for material_id in job.studio_material_ids:
                self._studio_material(conn, business.id, material_id, active=True)
            if conn.execute('SELECT count(*) FROM studio_outputs WHERE job_id=?', (job.id,)).fetchone()[0] != job.total:
                raise Conflict('Не все черновики сохранены.')
            if job.studio_campaign_id:
                campaign = self._studio_campaign(conn, business.id, job.studio_campaign_id)
                if len(campaign['assets']) != 4 or campaign['exports_error']:
                    raise Conflict('Текстовые черновики сохранены, но карточки ещё не готовы.')
            updated = job.model_copy(update={'status': 'done', 'stage': 'done', 'updated_at': now, 'finished_at': now})
            conn.execute("UPDATE jobs SET status='done',data=? WHERE id=?", (updated.model_dump_json(), job.id))
            self._audit(conn, 'job', job.id, 'done', now, actor_id=actor)

    def studio_set_exports(self, owner_id, actor_id, business_id, campaign_id, assets, now, *, device_id=None,
                           error=None):
        with self._transaction() as conn:
            self._studio_access(conn, owner_id, actor_id, business_id, write=True, device_id=device_id, now=now)
            value = self._studio_campaign(conn, business_id, campaign_id)
            if not isinstance(assets, list) or len(assets) > 6:
                raise InvalidInput('Некорректный список карточек.')
            allowed_posts = set(value['post_ids'])
            safe_assets = []
            for item in assets:
                if set(item) - {'asset_id', 'format', 'post_id', 'revision', 'width', 'height'}:
                    raise InvalidInput('Некорректная карточка кампании.')
                asset = self._asset(conn, item.get('asset_id'), business_id)
                if asset.mime_type != 'image/png' or item.get('format') not in {'carousel', 'story'}:
                    raise InvalidInput('Нужна PNG-карточка кампании.')
                if item.get('post_id') not in allowed_posts:
                    raise InvalidInput('Карточка относится к другому посту.')
                post = self._post(conn, item['post_id'])
                self._check_revision(post, item.get('revision'))
                if (item.get('width', 1080) != 1080
                        or item.get('height', 1920 if item['format'] == 'story' else 1350)
                        != (1920 if item['format'] == 'story' else 1350)):
                    raise InvalidInput('Размер карточки не соответствует формату.')
                safe_assets.append(dict(item))
            row = conn.execute('SELECT data FROM studio_campaigns WHERE id=?', (campaign_id,)).fetchone()
            data = json.loads(row['data'])
            data['assets'] = safe_assets
            data['exports_error'] = error if error in {None, 'content_blocked', 'safety_unavailable', 'exports_failed'} else 'exports_failed'
            conn.execute('UPDATE studio_campaigns SET data=? WHERE id=?', (encoded(data), campaign_id))

    def studio_add_export_asset(self, owner, actor, job_id, post_id, revision, asset, now):
        """Register a rendered file only while the exact actor/device/job still has access."""
        with self._transaction() as conn:
            job = self._job(conn, job_id)
            business = self._studio_access(conn, owner, actor, job.business_id, write=True,
                                          device_id=job.studio_device_id, now=now)
            if job.kind != 'studio_campaign' or job.status != 'running' or job.requested_by != actor:
                raise Conflict('Кампания больше не выполняется.')
            if not business.profile_confirmed or business.profile_version != job.profile_version:
                raise Conflict('Профиль компании изменился во время сборки карточки.')
            post = self._post(conn, post_id)
            self._check_revision(post, revision)
            if (post.business_id != business.id or post.job_id != job.id
                    or post.profile_version != job.profile_version
                    or post.channel_id != (business.channel_id or '')
                    or not conn.execute('SELECT 1 FROM studio_outputs WHERE job_id=? AND post_id=?',
                                        (job_id, post_id)).fetchone()):
                raise Conflict('Пост или канал кампании изменился.')
            for material_id in job.studio_material_ids:
                self._studio_material(conn, business.id, material_id, active=True)
            if asset.business_id != business.id or asset.mime_type != 'image/png':
                raise InvalidInput('Карточке нужен PNG-файл этой компании.')
            previous = conn.execute('SELECT data FROM assets WHERE id=?', (asset.id,)).fetchone()
            if previous:
                if encoded(json.loads(previous['data'])) != encoded(asset.model_dump(mode='json')):
                    raise Conflict('Идентификатор карточки уже используется.')
                return asset
            conn.execute('INSERT INTO assets(id,business_id,data) VALUES(?,?,?)',
                         (asset.id, business.id, asset.model_dump_json()))
            self._audit(conn, 'asset', asset.id, 'studio_export', now, actor_id=actor,
                        business_id=business.id, job_id=job_id, post_id=post_id, revision=revision)
            return asset

    def studio_output_snapshots(self, owner, actor, business_id, post_id, now):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id)
            post = self._post(conn, post_id)
            if post.business_id != business_id:
                raise NotFound('Пост не найден в выбранной компании.')
            row = conn.execute('SELECT source_snapshot FROM studio_outputs WHERE post_id=?', (post_id,)).fetchone()
            return json.loads(row['source_snapshot']) if row else []

    def studio_get_passport(self, owner, actor, business_id, post_id, now):
        with self._reader() as conn:
            self._studio_access(conn, owner, actor, business_id)
            post = self._post(conn, post_id)
            if post.business_id != business_id:
                raise NotFound('Пост не найден в выбранной компании.')
            row = conn.execute('SELECT data FROM studio_passports WHERE post_id=? AND revision=?',
                               (post_id, post.revision)).fetchone()
            return json.loads(row['data']) if row else None

    def studio_save_passport(self, owner, actor, business_id, passport, now):
        with self._transaction() as conn:
            self._studio_access(conn, owner, actor, business_id, write=True)
            post = self._post(conn, passport['post_id'])
            if post.business_id != business_id:
                raise NotFound('Пост не найден в выбранной компании.')
            self._check_revision(post, passport['revision'])
            row = conn.execute('SELECT data FROM studio_passports WHERE post_id=? AND revision=?',
                               (post.id, post.revision)).fetchone()
            if row:
                return json.loads(row['data'])
            conn.execute('INSERT INTO studio_passports VALUES(?,?,?,?)',
                         (post.id, post.revision, business_id, encoded(passport)))
            self._audit(conn, 'studio_passport', post.id, 'created', now, actor_id=actor, revision=post.revision)
            return passport

    def studio_review_claim(self, owner, actor, business_id, post_id, claim_id, body, now):
        with self._transaction() as conn:
            self._studio_access(conn, owner, actor, business_id, write=True)
            post = self._post(conn, post_id)
            if post.business_id != business_id:
                raise NotFound('Пост не найден в выбранной компании.')
            self._check_revision(post, body.revision)
            row = conn.execute('SELECT data FROM studio_passports WHERE post_id=? AND revision=?',
                               (post.id, post.revision)).fetchone()
            if row is None:
                raise NotFound('Сначала подготовьте паспорт этой версии поста.')
            passport = json.loads(row['data'])
            claim = next((item for item in passport['claims'] if item['id'] == claim_id), None)
            if claim is None:
                raise NotFound('Утверждение не найдено.')
            if body.status == 'confirmed':
                candidate = next((e for e in claim['evidence'] if e['id'] == body.evidence_id and e['eligible']), None)
                if candidate is None:
                    raise InvalidInput('Выберите выдержку из собственного материала или источника компании.')
                if candidate['source_type'] == 'material':
                    current = self._studio_material(conn, business_id, candidate['source_id'], active=True)
                    if current['purpose'] != 'own':
                        raise InvalidInput('Чужой материал не подтверждает факты нашей компании.')
                else:
                    current = conn.execute('SELECT data FROM sources WHERE id=? AND business_id=?',
                                           (candidate['source_id'], business_id)).fetchone()
                    if current is None or digest(encoded(json.loads(current['data']))) != candidate['source_digest']:
                        raise Conflict('Источник изменён или удалён. Требуется новая проверка.')
            claim.update(status=body.status, comment=body.comment, reviewed_by=actor,
                         reviewed_at=stamp(now), selected_evidence_id=body.evidence_id)
            conn.execute('UPDATE studio_passports SET data=? WHERE post_id=? AND revision=?',
                         (encoded(passport), post.id, post.revision))
            self._audit(conn, 'studio_passport', post.id, 'claim_reviewed', now, actor_id=actor,
                        revision=post.revision, claim_id=claim_id, status=body.status)
            return passport
