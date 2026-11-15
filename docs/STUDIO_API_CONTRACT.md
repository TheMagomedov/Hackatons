# Studio workspace API — implementation contract

All dates are ISO 8601 UTC. Responses are JSON. Errors have `error` (bounded Russian message) and `code`.
All request IDs are client-generated strings, 1–100 characters; retry an unchanged action with the same ID.
No extension endpoint can approve, publish, administer users or read provider credentials.

## DTOs

`Material`: `{id,business_id,title,url,text,purpose,captured_at,created_at,created_by,archived}`.
`purpose`: `own|idea|competitor`. Title <=200, public HTTP(S) URL <=2048, text 1–16000, optional captured_at.
Manual `own|idea` text may omit `url` (stored as an empty string); competitor material requires its original URL.
Materials are separate from trusted business sources. `own` is a user declaration, not automatically verified truth.

`Campaign`: `{id,business_id,name,brief,material_ids,job_id,status,created_at,updated_at,post_ids,items,error,assets,exports_error}`.
`status`: `pending|running|done|failed|partial|cancelled`.
`items`: `[{index,goal,post_id,status}]`; goals are `inform|explain|engage`.
V1 prepares three independently reviewable text posts, then three PNG carousel pages (1080×1350) and
one PNG story (1080×1920), using the exact draft text and local brand templates.
`assets`: `[{asset_id,format:"carousel|story",post_id,revision,width,height}]`.
Before completion this list is empty. A failed export retains saved posts, reports `status:"partial"`
and a bounded `exports_error`; it is not reported as complete. No generated output is automatically approved.

`Passport`: `{post_id,revision,created_at,claims,disclaimer}`.
`claims`: `[{id,text,kind,status,comment,reviewed_by,reviewed_at,selected_evidence_id,evidence}]`.
`kind`: `number|characteristic|comparison`; `status`: `unreviewed|confirmed|needs_changes|not_applicable`.
`evidence`: `[{id,source_type,source_id,title,url,excerpt,eligible,reason,captured_at,source_digest}]`.
Evidence is a candidate excerpt, never an automatically proven claim. Only current same-company trusted-source snapshots
and own materials are eligible for manual confirmation; idea/competitor materials cannot confirm own-company facts.
An edited post has a different revision and requires a new passport/review.

## Authenticated Mini App routes

Prefix: `/mini/api/studio/business/{business_id}`; normal verified Telegram/VK authentication.
Reviewer may read. Operator/owner/admin with current company access may mutate. Device administration is actor-own,
with owner/admin permitted to revoke devices of this company.

| Method/path | Body | Result |
|---|---|---|
| GET `/materials?archived=0` | — | `{items:[Material]}` |
| POST `/materials` | `{title,url,text,purpose,captured_at?,request_id}` | Material |
| POST `/materials/{id}/archive` | `{archived:true}` | Material |
| POST `/prepare` | `{material_id,brief,request_id}` | `{job,material_id}` |
| GET `/campaigns` | — | `{items:[Campaign]}` |
| POST `/campaigns` | `{name,brief,material_ids:[id],request_id}` | Campaign |
| GET `/campaigns/{id}` | — | Campaign |
| GET `/jobs/{id}` | — | `{job,post_ids}` |
| GET `/posts/{id}/passport` | — | `{passport:Passport|null}` |
| POST `/posts/{id}/passport` | `{revision}` | Passport |
| POST `/posts/{id}/passport/claims/{claim_id}` | `{revision,status,comment?,evidence_id?}` | Passport |
| POST `/pairings/approve` | `{code}` | `{approved:true,device_name,company:{id,name}}` |
| GET `/devices` | — | `{items:[{id,name,business_id,actor_id,created_at,expires_at,revoked_at,last_used_at}]}` |
| POST `/devices/{id}/revoke` | `{}` | `{revoked:true}` |

`brief`: 1–2000 chars. Campaign `name`: 1–120. Material list: 1–5 distinct same-company active IDs.
Claim comment: ≤500 chars. `confirmed` requires a current eligible `evidence_id`; a match alone is never confirmation.
Campaigns require `MAX_POSTS_PER_JOB >= 3`; smaller configured limits reject queueing before any AI call.
Generation returns a persistent pending job; poll at >=3 seconds. Every post requires existing studio approval.

## Extension routes

Prefix: `/mini/extension/v1`.

Anonymous pairing:

- POST `/pairings` `{device_name}` -> `{pairing_id,code,poll_secret,expires_at,poll_after:3,approval_url:null}`.
  Show code and ask user to open their existing Telegram studio → Business → Studio workspace → Connect extension.
  No fabricated Telegram bot URL is returned when the service does not know the public bot username.
- POST `/pairings/{pairing_id}/poll` `{poll_secret}` -> `{status:"pending",poll_after:3}` or
  `{status:"approved",access_token,expires_at,scopes:["read","capture","prepare"],company:{id,name}}`.
  Expired/revoked/invalid pairing -> bounded error. Stop polling after expiration. Pairing expires after 10 minutes.

Authenticated routes use `Authorization: Bearer <access_token>` and are bound to the approved actor and exactly one company:

| Method/path | Body | Result |
|---|---|---|
| GET `/me` | — | `{company:{id,name},scopes:["read","capture","prepare"],expires_at}` |
| GET `/materials` | — | `{items:[Material]}` |
| POST `/materials` | same capture DTO | Material |
| POST `/prepare` | `{material_id,brief,request_id}` | `{job,material_id}` |
| GET `/campaigns` | — | `{items:[Campaign]}` |
| POST `/campaigns` | same campaign DTO | Campaign |
| GET `/campaigns/{id}` | — | Campaign |
| GET `/jobs/{id}` | — | `{job,post_ids}` |
| POST `/disconnect` | `{}` | `{revoked:true}` |

The company is derived from the session, not accepted from an untrusted body. Device token expires after 24 hours.
Runtime rechecks current actor/company permissions and revocation; extension sessions are not regular Mini App sessions.
