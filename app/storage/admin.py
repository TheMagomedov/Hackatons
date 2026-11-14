"""Bounded owner-scoped administration views; no provider calls or private payloads."""

import re
from datetime import UTC, timedelta

from app.shared.errors import Forbidden, InvalidInput, NotFound
from app.shared.models import Business, Job

JOB_STATUSES = frozenset({'pending', 'running', 'done', 'failed', 'cancelled'})
COUNT_FIELDS = ('posts_total', 'posts_review', 'posts_approved', 'posts_published',
                'posts_failed', 'posts_delivery_unknown', 'jobs_pending', 'jobs_running', 'jobs_failed')


class AdminRepository:
    def _admin_business(self, conn, owner_id, business_id):
        business = self._business(conn, business_id)
        if business.owner_id != owner_id:
            raise Forbidden('Компания недоступна в этом пространстве.')
        return business

    def admin_companies(self, owner_id, now):
        start = now.astimezone(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
        with self._reader(read_only=True) as conn:
            companies = [Business.model_validate_json(row['data']) for row in conn.execute(
                "SELECT data FROM businesses WHERE json_extract(data,'$.owner_id')=? ORDER BY rowid DESC",
                (owner_id,))]
            counters = {business.id: dict.fromkeys(COUNT_FIELDS, 0) for business in companies}
            for table in ('posts', 'jobs'):
                rows = conn.execute(
                    f"SELECT x.business_id,x.status,COUNT(*) AS n FROM {table} x JOIN businesses b ON b.id=x.business_id "
                    "WHERE json_extract(b.data,'$.owner_id')=? GROUP BY x.business_id,x.status", (owner_id,))
                for row in rows:
                    entry = counters[row['business_id']]
                    if table == 'posts':
                        entry['posts_total'] += row['n']
                    field = table + '_' + row['status']
                    if field in entry:
                        entry[field] += row['n']
            used = {row['business_id']: row['n'] for row in conn.execute(
                "SELECT o.business_id,COUNT(*) AS n FROM ai_operations o JOIN businesses b ON b.id=o.business_id "
                "WHERE o.owner_id=? AND json_extract(b.data,'$.owner_id')=? AND o.created_at>=? AND o.created_at<? "
                "GROUP BY o.business_id", (owner_id, owner_id, start.isoformat(timespec='microseconds'),
                                           (start + timedelta(days=1)).isoformat(timespec='microseconds')))}
            return [{
                'id': b.id, 'name': b.name, 'archived': b.archived,
                'profile_confirmed': b.profile_confirmed, 'channel_connected': bool(b.channel_id),
                'publications_paused': b.publications_paused, 'automation_enabled': b.automation_enabled,
                'ai_daily_limit': b.ai_daily_limit, 'ai_used_today': used.get(b.id, 0), **counters[b.id],
            } for b in companies]

    def admin_team(self, owner_id):
        with self._reader(read_only=True) as conn:
            rows = conn.execute(
                'SELECT m.actor_id,m.role,m.granted_at,m.revoked_at,COALESCE(s.scope,\'all\') AS scope '
                'FROM access_members m LEFT JOIN company_scopes s ON s.owner_id=m.owner_id AND s.actor_id=m.actor_id '
                'WHERE m.owner_id=? AND m.actor_id<>? ORDER BY m.actor_id', (owner_id, owner_id)).fetchall()
            grants = {}
            for row in conn.execute(
                "SELECT c.actor_id,c.role,b.id,json_extract(b.data,'$.name') AS name FROM company_members c "
                "JOIN businesses b ON b.id=c.business_id WHERE json_extract(b.data,'$.owner_id')=? "
                "ORDER BY b.rowid", (owner_id,)):
                grants.setdefault(row['actor_id'], []).append({
                    'id': row['id'], 'name': row['name'], 'role': row['role'],
                })
            owner = {'actor_id': owner_id, 'role': 'owner', 'active': True, 'scope': 'all',
                     'granted_at': None, 'revoked_at': None, 'companies': [], 'configured_admin': False}
            members = []
            for row in rows:
                active = row['revoked_at'] is None
                companies = grants.get(row['actor_id'], [])
                if row['role'] == 'reviewer':
                    companies = [{**item, 'role': 'reviewer' if item['role'] != 'none' else 'none'}
                                 for item in companies]
                role = self._access_role(conn, owner_id, row['actor_id']) or 'none'
                members.append({'actor_id': row['actor_id'], 'role': role,
                                'active': active, 'scope': 'all' if role == 'admin' else row['scope'],
                                'granted_at': row['granted_at'], 'revoked_at': row['revoked_at'],
                                'companies': [] if role == 'admin' else companies,
                                'configured_admin': self.is_configured_admin(owner_id, row['actor_id'])})
            return {'owner_id': owner_id, 'items': [owner, *members]}

    def admin_set_member_role(self, owner_id, member_id, role, now, *, performed_by=None):
        actor_id = owner_id if performed_by is None else performed_by
        if type(member_id) is not int or member_id <= 0 or member_id == owner_id:
            raise InvalidInput('Права владельца пространства изменять нельзя.')
        if role not in {'operator', 'reviewer', 'none'}:
            raise InvalidInput('Выберите роль оператора, наблюдателя или отзовите доступ.')
        with self._transaction() as conn:
            if performed_by is not None:
                self._require_admin_actor(conn, owner_id, performed_by)
            old = conn.execute('SELECT role,revoked_at FROM access_members WHERE owner_id=? AND actor_id=?',
                               (owner_id, member_id)).fetchone()
            if old is None:
                raise NotFound('Участник ещё не принял приглашение в это пространство.')
            if role == 'none':
                # Keep revocation and its audit atomic, including a co-admin's self-revocation.
                self._revoke_access_member(conn, owner_id, member_id, now, performed_by=performed_by)
                self._audit(conn, 'access_member', str(member_id), 'role_changed', now,
                            owner_id=owner_id, actor_id=actor_id, role=role)
                return
            if old['role'] == role and old['revoked_at'] is None:
                return
            # A later re-grant must not revive the old operator's approvals or old invitations.
            self._audit(conn, 'access_member', str(member_id), 'revoked', now,
                        owner_id=owner_id, actor_id=actor_id, origin='admin_role_change')
            conn.execute('UPDATE access_members SET role=?,granted_at=?,revoked_at=NULL '
                         'WHERE owner_id=? AND actor_id=?',
                         (role, now.astimezone(UTC).isoformat(timespec='microseconds'), owner_id, member_id))
            self._audit(conn, 'access_member', str(member_id), 'role_changed', now,
                        owner_id=owner_id, actor_id=actor_id, role=role)

    def admin_jobs(self, owner_id, *, business_id=None, status=None, limit=50):
        if type(limit) is not int or not 1 <= limit <= 100 or (status is not None and status not in JOB_STATUSES):
            raise InvalidInput('Неверный статус или размер списка заданий.')
        with self._reader(read_only=True) as conn:
            if business_id is not None:
                self._admin_business(conn, owner_id, business_id)
            rows = conn.execute(
                "SELECT j.data,b.data AS business FROM jobs j JOIN businesses b ON b.id=j.business_id "
                "WHERE json_extract(b.data,'$.owner_id')=? AND (? IS NULL OR j.business_id=?) "
                'AND (? IS NULL OR j.status=?) ORDER BY j.created_at DESC,j.id DESC LIMIT ?',
                (owner_id, business_id, business_id, status, status, limit + 1)).fetchall()
            result = []
            fields = {'id', 'business_id', 'kind', 'status', 'stage', 'processed', 'total', 'created_at',
                      'updated_at', 'started_at', 'finished_at', 'requested_by'}
            for row in rows[:limit]:
                job = Job.model_validate_json(row['data'])
                business = Business.model_validate_json(row['business'])
                result.append({**job.model_dump(mode='json', include=fields), 'business_name': business.name,
                               'can_cancel': not business.archived and (
                                   job.status == 'pending' or job.kind == 'visual' and job.status == 'running')})
            return {'items': result, 'more': len(rows) > limit}

    def admin_audit(self, owner_id, *, business_id=None, limit=50):
        if type(limit) is not int or not 1 <= limit <= 100:
            raise InvalidInput('Размер журнала должен быть от 1 до 100.')
        with self._reader(read_only=True) as conn:
            if business_id is not None:
                self._admin_business(conn, owner_id, business_id)
            # Resolve ownership from persisted resources, never just an arbitrary actor or ID in details.
            # Old global membership events without provable ownership are intentionally omitted.
            rows = conn.execute("""
                WITH resources(entity_type,entity_id,business_id) AS (
                    SELECT 'business',id,id FROM businesses
                    UNION ALL SELECT 'post',id,business_id FROM posts
                    UNION ALL SELECT 'job',id,business_id FROM jobs
                    UNION ALL SELECT 'source',id,business_id FROM sources
                    UNION ALL SELECT 'asset',id,business_id FROM assets
                    UNION ALL SELECT 'ai_operation',id,business_id FROM ai_operations
                    UNION ALL SELECT 'notification',id,business_id FROM notifications
                    UNION ALL SELECT 'api_key',id,business_id FROM api_keys
                    UNION ALL SELECT 'campaigns',id,business_id FROM campaigns
                    UNION ALL SELECT 'leads',id,business_id FROM leads
                    UNION ALL SELECT 'lead',id,business_id FROM leads
                    UNION ALL SELECT 'access_invite',invite_id,business_id FROM invite_companies
                ), resolved AS (
                    SELECT a.*,COALESCE(r.business_id,
                        CASE WHEN a.entity_type IN ('manual_draft','company_access')
                             THEN json_extract(a.details,'$.business_id') END,
                        CASE WHEN a.entity_type='workspace_action' THEN COALESCE(
                             (SELECT id FROM businesses WHERE id=a.entity_id),
                             (SELECT business_id FROM posts WHERE id=a.entity_id),
                             (SELECT business_id FROM jobs WHERE id=a.entity_id)) END) AS bid
                    FROM audit a LEFT JOIN resources r ON r.entity_type=a.entity_type AND r.entity_id=a.entity_id
                )
                SELECT a.id,a.at,a.entity_type,a.entity_id,a.action,a.bid,
                       json_extract(b.data,'$.name') AS business_name,
                       json_extract(a.details,'$.actor_id') AS actor_id
                FROM resolved a LEFT JOIN businesses b ON b.id=a.bid
                WHERE (? IS NULL OR a.bid=?) AND (
                    json_extract(b.data,'$.owner_id')=? OR (a.bid IS NULL AND (
                        (a.entity_type='access_invite' AND EXISTS (
                            SELECT 1 FROM access_invites i WHERE i.id=a.entity_id AND i.owner_id=?)) OR
                        (a.entity_type='access_member' AND (
                            json_extract(a.details,'$.owner_id')=? OR EXISTS (
                                SELECT 1 FROM access_invites i WHERE i.id=json_extract(a.details,'$.invite_id')
                                AND i.owner_id=?))) OR
                        (a.entity_type='workspace_action' AND a.entity_id='workspace'
                         AND json_extract(a.details,'$.actor_id')=?)
                    )))
                ORDER BY a.id DESC LIMIT ?
                """, (business_id, business_id, owner_id, owner_id, owner_id, owner_id, owner_id, limit + 1)).fetchall()
            items = []
            for row in rows[:limit]:
                entity_id = row['entity_id']
                if not re.fullmatch(r'(?:[a-f0-9-]{36}|[0-9]{1,20}|workspace)', entity_id):
                    entity_id = row['bid']  # Manual request IDs can contain arbitrary user text.
                action = row['action'] if re.fullmatch(r'[a-z][a-z0-9_:]{0,79}', row['action']) else 'other'
                actor = row['actor_id']
                items.append({'id': row['id'], 'at': row['at'], 'entity_type': row['entity_type'],
                              'entity_id': entity_id, 'action': action, 'business_id': row['bid'],
                              'business_name': row['business_name'],
                              'actor_id': actor if type(actor) is int and actor > 0 else None})
            return {'items': items, 'more': len(rows) > limit}
