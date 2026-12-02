-- Explicit per-post source reuse. No existing post, provenance, claim or schedule is reset.
create table content_dedupe.repost_authorizations (
 id uuid primary key,
 owner uuid not null references auth.users(id),
 original_post_id uuid not null references public.content_posts(id),
 source_review_id uuid not null references public.content_review_items(id),
 source_review_revision integer not null,
 review_id uuid not null unique references public.content_review_items(id),
 post_id uuid not null unique,
 source_id uuid not null,
 model text not null check(model in('kiikii','tuuva')),
 target_ig_user_id text not null,
 output_sha256 text not null check(output_sha256 ~ '^[a-f0-9]{64}$'),
 bytes bigint not null check(bytes between 12 and 41943040),
 caption text not null check(length(btrim(caption)) between 1 and 2200),
 scheduled_for timestamptz not null,
 expires_at timestamptz not null,
 permission jsonb not null check(jsonb_typeof(permission)='object' and permission<>'{}'::jsonb),
 state text not null default 'authorized' check(state in('authorized','prepared','reserved','consumed','revoked')),
 consumed_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 check(expires_at=scheduled_for+interval '4 hours'),
 check((state='consumed')=(consumed_at is not null)),
 foreign key(owner,source_id) references content_dedupe.sources(owner,id)
);
alter table content_dedupe.repost_authorizations enable row level security;
revoke all on content_dedupe.repost_authorizations from public,anon,authenticated,service_role;
alter table public.content_posts add column repost_authorization_id uuid references content_dedupe.repost_authorizations(id);
-- Every excluded row is identity-bound by the BEFORE trigger below. Null authorization
-- retains the existing exact-byte uniqueness and the original source duplicate guard.
drop index public.content_posts_media_sha256_unique;
create unique index content_posts_media_sha256_unique on public.content_posts(user_id,media_sha256)
 where media_sha256 is not null and repost_authorization_id is null;
create unique index content_posts_one_repost_authorization on public.content_posts(repost_authorization_id)
 where repost_authorization_id is not null;

create function content_dedupe.confirmed_publication(p_post uuid,p_target text) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.content_posts p join public.content_publications v on v.content_post_id=p.id
 where p.id=p_post and p.status='published' and p.target_ig_user_id=p_target and v.channel='reel'
 and v.status='published' and v.platform_media_id is not null and v.published_ig_user_id=p_target)
$$;

create function public.authorize_model_repost(p_authorization uuid,p_owner uuid,p_source_review uuid,
 p_original_post uuid,p_expected_sha text,p_scheduled_for timestamptz,p_caption text,p_permission jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare r public.content_review_items; original public.content_posts; binding content_dedupe.post_sources;
 a content_dedupe.repost_authorizations; source uuid; new_review uuid; new_post uuid; account_owner uuid;
begin
 if current_user<>'postgres' then raise exception 'REPOST_AUTHORIZATION: explicit operator authorization required'; end if;
 perform content_dedupe.assert_owner(p_owner);
 if p_authorization is null or p_expected_sha is null or p_expected_sha !~ '^[a-f0-9]{64}$'
 or p_caption is null or length(btrim(p_caption)) not between 1 and 2200
 or jsonb_typeof(p_permission) is distinct from 'object' or pg_column_size(p_permission)>16384
 or length(btrim(coalesce(p_permission->>'instruction_ref','')))=0 then raise exception 'REPOST_AUTHORIZATION: exact approval required'; end if;
 select * into a from content_dedupe.repost_authorizations where id=p_authorization;
 if found then
  if a.owner<>p_owner or a.source_review_id<>p_source_review or a.original_post_id<>p_original_post
   or a.output_sha256<>p_expected_sha or a.scheduled_for is distinct from p_scheduled_for or a.caption<>p_caption then
   raise exception 'REPOST_AUTHORIZATION: idempotency key already bound'; end if;
  return jsonb_build_object('authorization_id',a.id,'review_id',a.review_id,'post_id',a.post_id,'scheduled_for',a.scheduled_for,'state',a.state);
 end if;
 if p_scheduled_for is null or p_scheduled_for<=now()+interval '2 minutes' or p_scheduled_for>now()+interval '15 days' then
  raise exception 'REPOST_AUTHORIZATION: choose an exact future slot within 15 days'; end if;
 select * into r from public.content_review_items where id=p_source_review and user_id=p_owner;
 if not found or r.status<>'approved' or r.sha256 is distinct from p_expected_sha or r.reviewed_at is null then
  raise exception 'REPOST_AUTHORIZATION: approved exact output required'; end if;
 select * into original from public.content_posts where id=p_original_post and user_id=p_owner and destination=r.model;
 if not found or not content_dedupe.confirmed_publication(original.id,original.target_ig_user_id) then
  raise exception 'REPOST_AUTHORIZATION: verified published source required'; end if;
 select owner into account_owner from content_dedupe.account_owners where target_ig_user_id=original.target_ig_user_id for update;
 if account_owner is distinct from p_owner then raise exception 'REPOST_AUTHORIZATION: account owner changed'; end if;
 source:=content_dedupe.resolve_review(p_owner,r.id);
 select * into binding from content_dedupe.post_sources where post_id=original.id;
 if not found or binding.owner<>p_owner or binding.model<>r.model or binding.source_id<>source
  or binding.target_ig_user_id<>original.target_ig_user_id or binding.output_sha256 is distinct from original.media_sha256 then
  raise exception 'REPOST_AUTHORIZATION: source provenance mismatch'; end if;
 if exists(select 1 from content_dedupe.repost_authorizations x where x.owner=p_owner and x.target_ig_user_id=original.target_ig_user_id
  and x.source_id=source and x.state<>'revoked' and x.scheduled_for<p_scheduled_for+interval '4 hours' and x.expires_at>p_scheduled_for) then
  raise exception 'REPOST_AUTHORIZATION: source windows overlap'; end if;
 if exists(select 1 from content_dedupe.repost_authorizations x where x.owner=p_owner and x.target_ig_user_id=original.target_ig_user_id
  and x.source_id=source and x.state='consumed' and not content_dedupe.confirmed_publication(x.post_id,x.target_ig_user_id)) then
  raise exception 'REPOST_AUTHORIZATION: earlier attempt requires reconciliation'; end if;
 new_review:=gen_random_uuid();new_post:=gen_random_uuid();
 -- Approval refers to already-reviewed bytes. Prepare must copy and SHA-verify
 -- those bytes before creating a publishable post; missing copies cannot publish.
 insert into public.content_review_items(id,user_id,model,title,caption,status,media_path,sha256,bytes,reviewed_at)
 values(new_review,p_owner,r.model,r.title,p_caption,'approved',p_owner::text||'/'||new_review::text||'/video.mp4',r.sha256,r.bytes,now());
 insert into content_dedupe.repost_authorizations(id,owner,original_post_id,source_review_id,source_review_revision,review_id,post_id,
  source_id,model,target_ig_user_id,output_sha256,bytes,caption,scheduled_for,expires_at,permission)
 values(p_authorization,p_owner,original.id,r.id,r.revision,new_review,new_post,source,r.model,original.target_ig_user_id,r.sha256,r.bytes,
  p_caption,p_scheduled_for,p_scheduled_for+interval '4 hours',p_permission);
 return jsonb_build_object('authorization_id',p_authorization,'review_id',new_review,'post_id',new_post,'scheduled_for',p_scheduled_for,'state','authorized');
end $$;
revoke all on function public.authorize_model_repost(uuid,uuid,uuid,uuid,text,timestamptz,text,jsonb) from public,anon,authenticated,service_role;

create function content_dedupe.reserve_repost(p_post uuid,p_mode text) returns boolean
language plpgsql security definer set search_path='' as $$
declare p public.content_posts; a content_dedupe.repost_authorizations; r public.content_review_items; source uuid;
begin
 select * into p from public.content_posts where id=p_post;
 if p.repost_authorization_id is null then return false; end if;
 select * into a from content_dedupe.repost_authorizations where id=p.repost_authorization_id for update;
 select * into r from public.content_review_items where id=a.review_id;
 if a.id is null or a.post_id<>p.id or a.owner<>p.user_id or a.model<>p.destination or a.target_ig_user_id<>p.target_ig_user_id
  or a.output_sha256 is distinct from p.media_sha256 or a.caption<>p.caption or r.publish_post_id is distinct from p.id
  or r.status<>'approved' or r.sha256 is distinct from a.output_sha256 or r.caption<>a.caption
  or a.state='revoked' or p_mode='seed' then raise exception 'REPOST_AUTHORIZATION: authorization identity changed'; end if;
 source:=content_dedupe.resolve_review(p.user_id,r.id);
 if source<>a.source_id or not content_dedupe.confirmed_publication(a.original_post_id,a.target_ig_user_id) then
  raise exception 'REPOST_AUTHORIZATION: published provenance changed'; end if;
 if a.state<>'consumed' and now()>a.expires_at then raise exception 'REPOST_AUTHORIZATION: authorization expired'; end if;
 if p_mode='consume' and a.state<>'consumed' then
  if p.status<>'publishing' or now()<a.scheduled_for then raise exception 'REPOST_AUTHORIZATION: outside authorized publication window'; end if;
  if exists(select 1 from content_dedupe.repost_authorizations x where x.owner=a.owner and x.target_ig_user_id=a.target_ig_user_id
   and x.source_id=a.source_id and x.id<>a.id and x.state='consumed' and not content_dedupe.confirmed_publication(x.post_id,x.target_ig_user_id)) then
   raise exception 'REPOST_AUTHORIZATION: earlier attempt requires reconciliation'; end if;
  update content_dedupe.repost_authorizations set state='consumed',consumed_at=clock_timestamp() where id=a.id;
 elsif p_mode='reserve' and a.state in('authorized','prepared') then
  update content_dedupe.repost_authorizations set state='reserved' where id=a.id;
 end if;
 return true;
end $$;

create or replace function content_dedupe.reserve_post(p_post_id uuid,p_mode text default 'reserve')
returns uuid language plpgsql security definer set search_path='' as $$
declare p public.content_posts; r public.content_review_items; b content_dedupe.post_sources;
 source uuid; c content_dedupe.claims; h content_dedupe.output_claims; wanted text;
 has_receipt boolean; uncertain boolean; account_owner uuid; authorized_repost boolean;
begin
 if p_mode not in ('reserve','consume','seed') then raise exception 'SOURCE_REVIEW_REQUIRED: invalid guard operation'; end if;
 select * into p from public.content_posts where id=p_post_id for update;
 if not found or p.destination not in ('kiikii','tuuva') then
  raise exception 'SOURCE_REVIEW_REQUIRED: model post required';
 end if;
 perform content_dedupe.assert_owner(p.user_id);
 if p.target_ig_user_id is null or p.target_ig_user_id !~ '^[0-9]{5,30}$' or p.media_sha256 is null then
  raise exception 'SOURCE_REVIEW_REQUIRED: exact Instagram target and output hash required';
 end if;
 insert into content_dedupe.account_owners(target_ig_user_id,owner) values(p.target_ig_user_id,p.user_id)
 on conflict do nothing;
 select owner into account_owner from content_dedupe.account_owners where target_ig_user_id=p.target_ig_user_id for update;
 if account_owner is distinct from p.user_id then
  raise exception 'SOURCE_REVIEW_REQUIRED: Instagram account ownership changed; reconcile its existing publication history';
 end if;
 select * into r from public.content_review_items where publish_post_id=p.id and user_id=p.user_id and model=p.destination;
 if not found or r.sha256 is distinct from p.media_sha256 then
  raise exception 'SOURCE_REVIEW_REQUIRED: post does not match a reviewed output';
 end if;
 source:=content_dedupe.resolve_review(p.user_id,r.id);
 select * into b from content_dedupe.post_sources where post_id=p.id;
 if found and (b.owner<>p.user_id or b.model<>p.destination or b.review_id<>r.id or b.source_id<>source or
  b.target_ig_user_id<>p.target_ig_user_id or b.output_sha256<>p.media_sha256) then
  raise exception 'SOURCE_REVIEW_REQUIRED: prepared post provenance changed';
 end if;
 select exists(select 1 from public.content_publications where content_post_id=p.id and channel='reel' and
  (platform_media_id is not null or status='published')) into has_receipt;
 select exists(select 1 from public.content_publications where content_post_id=p.id and channel='reel' and
  (external_action_started_at is not null or recovery_required)) into uncertain;
 if exists(select 1 from public.content_publications where content_post_id=p.id and channel='reel' and
  published_ig_user_id is not null and published_ig_user_id<>p.target_ig_user_id) then
  raise exception 'SOURCE_REVIEW_REQUIRED: published account differs from approved target';
 end if;
 if p_mode='seed' then
  if p.status='published' or has_receipt then wanted:='historical';
  elsif uncertain then wanted:='uncertain';
  elsif p.status in ('scheduled','publishing') then wanted:='reserved';
  else raise exception 'SOURCE_REVIEW_REQUIRED: historical seed requires scheduled or externally attempted post'; end if;
 else wanted:=case when p_mode='consume' then 'consumed' else 'reserved' end;
 end if;
 authorized_repost:=content_dedupe.reserve_repost(p.id,p_mode);
 insert into content_dedupe.claims(owner,target_ig_user_id,source_id,post_id,state)
 values(p.user_id,p.target_ig_user_id,source,p.id,wanted) on conflict do nothing;
 select * into c from content_dedupe.claims where owner=p.user_id and target_ig_user_id=p.target_ig_user_id and source_id=source for update;
 if not found then raise exception 'SOURCE_REVIEW_REQUIRED: source reservation is missing'; end if;
 if c.post_id is distinct from p.id and not (authorized_repost and c.state in ('historical','consumed') and content_dedupe.confirmed_publication(c.post_id,p.target_ig_user_id)) and not (p_mode='seed' and wanted in ('historical','uncertain') and c.state in ('historical','uncertain','consumed')) then
  raise exception 'DUPLICATE_SOURCE: source already reserved or used on this Instagram account (post %)',c.post_id;
 end if;
 insert into content_dedupe.output_claims(owner,target_ig_user_id,output_sha256,post_id,state)
 values(p.user_id,p.target_ig_user_id,p.media_sha256,p.id,wanted) on conflict do nothing;
 select * into h from content_dedupe.output_claims where owner=p.user_id and target_ig_user_id=p.target_ig_user_id and output_sha256=p.media_sha256 for update;
 if not found then raise exception 'SOURCE_REVIEW_REQUIRED: output reservation is missing'; end if;
 if h.post_id is distinct from p.id and not (authorized_repost and h.state in ('historical','consumed') and content_dedupe.confirmed_publication(h.post_id,p.target_ig_user_id)) and not (p_mode='seed' and wanted in ('historical','uncertain') and h.state in ('historical','uncertain','consumed')) then
  raise exception 'DUPLICATE_SOURCE: exact output already reserved or used on this Instagram account (post %)',h.post_id;
 end if;
 -- Claims never become reusable because of a failed HTTP response or a status edit.
 if wanted<>'reserved' then
  update content_dedupe.claims set state=wanted,updated_at=clock_timestamp()
   where owner=p.user_id and target_ig_user_id=p.target_ig_user_id and source_id=source and post_id=p.id;
  update content_dedupe.output_claims set state=wanted,updated_at=clock_timestamp()
   where owner=p.user_id and target_ig_user_id=p.target_ig_user_id and output_sha256=p.media_sha256 and post_id=p.id;
 end if;
 insert into content_dedupe.post_sources(post_id,owner,model,review_id,source_id,target_ig_user_id,output_sha256)
 values(p.id,p.user_id,p.destination,r.id,source,p.target_ig_user_id,p.media_sha256) on conflict do nothing;
 return source;
end $$;



create function content_dedupe.guard_repost_identity() returns trigger
language plpgsql security definer set search_path='' as $$
declare a content_dedupe.repost_authorizations;
begin
 if TG_OP='UPDATE' and new.repost_authorization_id is distinct from old.repost_authorization_id then raise exception 'REPOST_AUTHORIZATION: identity is immutable'; end if;
 if TG_OP='DELETE' then
  if old.repost_authorization_id is null then return old; end if;
  select * into a from content_dedupe.repost_authorizations where id=old.repost_authorization_id for update;
  if a.state='consumed' then raise exception 'REPOST_AUTHORIZATION: attempted history cannot be deleted'; end if;
  update content_dedupe.repost_authorizations set state='revoked' where id=a.id;
  return old;
 end if;
 if new.repost_authorization_id is null then return new; end if;
 select * into a from content_dedupe.repost_authorizations where id=new.repost_authorization_id;
 if a.id is null or a.post_id<>new.id or a.owner<>new.user_id or a.model<>new.destination or a.target_ig_user_id<>new.target_ig_user_id
  or a.output_sha256 is distinct from new.media_sha256 or a.caption<>new.caption or new.publish_mode<>'normal'
  or new.content_type<>'reel' or cardinality(new.primary_media_storage_paths)<>0 or new.cover_storage_path is not null
  or new.reel_storage_path is distinct from a.owner::text||'/model-review/'||a.review_id::text||'/'||a.output_sha256||'.mp4'
  or a.state='revoked' then raise exception 'REPOST_AUTHORIZATION: post does not match approval'; end if;
 if new.status in('scheduled','publishing') then
  if new.scheduled_for is distinct from a.scheduled_for or (a.state<>'consumed' and now()>a.expires_at) then raise exception 'REPOST_AUTHORIZATION: schedule or expiry changed'; end if;
  if new.status='publishing' and now()<a.scheduled_for then raise exception 'REPOST_AUTHORIZATION: publication is not due'; end if;
 end if;
 return new;
end $$;
create trigger model_repost_identity_guard before insert or update or delete on public.content_posts
 for each row execute function content_dedupe.guard_repost_identity();

create function content_dedupe.guard_repost_first_action() returns trigger
language plpgsql security definer set search_path='' as $$
declare p public.content_posts; a content_dedupe.repost_authorizations;
begin
 if new.channel<>'reel' or new.external_action_started_at is null or (TG_OP='UPDATE' and old.external_action_started_at is not null) then return new; end if;
 select * into p from public.content_posts where id=new.content_post_id;
 if p.repost_authorization_id is null then return new; end if;
 -- The following existing source guard acquires post -> account -> authorization.
 -- Do not invert that order here; the publication row already serializes its first intent.
 select * into a from content_dedupe.repost_authorizations where id=p.repost_authorization_id;
 if a.state='consumed' then raise exception 'REPOST_AUTHORIZATION: external attempt already consumed'; end if;
 return new;
end $$;
create trigger model_repost_first_action_guard before insert or update on public.content_publications
 for each row execute function content_dedupe.guard_repost_first_action();

create function content_dedupe.model_repost_command(p_user uuid,p_action text,p_data jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a content_dedupe.repost_authorizations; r public.content_review_items; source public.content_review_items;
 p public.content_posts; account public.ig_connections; path text; policy record;
begin
 perform content_dedupe.assert_owner(p_user);
 select * into a from content_dedupe.repost_authorizations where owner=p_user and review_id=(p_data->>'id')::uuid;
 if not found then return null; end if;
 select * into source from public.content_review_items where id=a.source_review_id;
 if p_action='lookup' then return to_jsonb(a)||jsonb_build_object('source_media_path',source.media_path,'review_media_path',a.owner::text||'/'||a.review_id::text||'/video.mp4'); end if;
 -- Existing review commands lock review -> post; publisher guards then lock
 -- account -> authorization. Keep that order to avoid a cross-path deadlock.
 select * into source from public.content_review_items where id=a.source_review_id for share;
 select * into r from public.content_review_items where id=a.review_id and user_id=p_user for update;
 -- Share the ordinary scheduler lock before post/account locks. Its daily count
 -- must not race a simultaneous ordinary or expressly authorized schedule.
 if p_action='schedule' then
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text||':'||a.model,0));
 end if;
 select * into p from public.content_posts where id=a.post_id for update;
 perform 1 from content_dedupe.account_owners where target_ig_user_id=a.target_ig_user_id and owner=p_user for update;
 select * into a from content_dedupe.repost_authorizations where id=a.id for update;
 if a.state='revoked' or (a.state<>'consumed' and now()>a.expires_at) then raise exception 'REPOST_AUTHORIZATION: authorization expired or revoked'; end if;
 if source.user_id<>p_user or source.status<>'approved' or source.revision<>a.source_review_revision
  or source.sha256 is distinct from a.output_sha256 or source.bytes<>a.bytes or source.model<>a.model
  or r.sha256 is distinct from a.output_sha256 or r.caption<>a.caption or r.status<>'approved' then raise exception 'REPOST_AUTHORIZATION: approved review changed'; end if;
 if not content_dedupe.confirmed_publication(a.original_post_id,a.target_ig_user_id) then raise exception 'REPOST_AUTHORIZATION: original receipt missing'; end if;
 select * into account from public.ig_connections where user_id=p_user and destination=a.model;
 if account.id is null or account.ig_user_id<>a.target_ig_user_id or account.status<>'active' or account.token_expires_at<=a.scheduled_for+interval '6 hours' then raise exception 'REPOST_AUTHORIZATION: account not ready'; end if;
 path:=p_user::text||'/model-review/'||r.id::text||'/'||a.output_sha256||'.mp4';
 -- A concurrent Prepare can have completed while this transaction waited.
 select * into p from public.content_posts where id=a.post_id for update;
 if p_action='prepare' then
  if p.id is not null then return jsonb_build_object('post_id',p.id,'status',p.status); end if;
  if p_data->>'sha256' is distinct from a.output_sha256 or p_data->>'storage_path' is distinct from path then raise exception 'REPOST_AUTHORIZATION: verified copy required'; end if;
  if not exists(select 1 from storage.objects where bucket_id='content-review' and name=r.media_path)
   or not exists(select 1 from storage.objects where bucket_id='ig-publish' and name=path) then raise exception 'REPOST_AUTHORIZATION: copied files missing'; end if;
  perform content_dedupe.bind_review_source(p_user,r.id,a.source_id,a.output_sha256,jsonb_build_object('kind','authorized_source_reuse','authorization_id',a.id,'source_review_id',source.id));
  insert into public.content_posts(id,user_id,post_key,title,caption,status,approved_at,approved_by,destination,target_ig_user_id,publish_mode,
   reel_storage_path,media_sha256,repost_authorization_id,highlight_enabled,share_to_feed,story_publish_mode)
  values(a.post_id,p_user,'model-review-'||r.id::text,r.title,a.caption,'approved',r.reviewed_at,p_user,a.model,a.target_ig_user_id,'normal',path,a.output_sha256,a.id,false,true,'manual_link_sticker') returning * into p;
  insert into public.content_publications(content_post_id,channel) values(p.id,'reel');
  update public.content_review_items set publish_post_id=p.id where id=r.id;
  update content_dedupe.repost_authorizations set state='prepared' where id=a.id;
  insert into public.content_events(content_post_id,event_type,detail) values(p.id,'intentional_repost_prepared',jsonb_build_object('authorization_id',a.id,'original_post_id',a.original_post_id,'review_id',r.id));
 elsif p_action='schedule' then
  if p.id is null or p_data->>'confirmation' is distinct from 'SCHEDULE' or p_data->>'publish_mode' is distinct from 'normal'
   or p_data->>'ig_user_id' is distinct from a.target_ig_user_id or (p_data->>'scheduled_for')::timestamptz is distinct from a.scheduled_for then raise exception 'REPOST_AUTHORIZATION: exact schedule confirmation required'; end if;
  if p.status in('scheduled','publishing','published') and p.scheduled_for=a.scheduled_for then return jsonb_build_object('post_id',p.id,'status',p.status); end if;
  if p.status<>'approved' or a.state='consumed' or a.scheduled_for<=now()+interval '2 minutes'
   or not exists(select 1 from public.profiles where id=p_user and publishing_paused=false) then raise exception 'REPOST_AUTHORIZATION: publication not ready'; end if;
  select * into policy from public.model_posting_policy(p_user,a.model);
  if (select count(*) from public.content_posts q where q.id<>p.id and q.user_id=p_user and q.destination=a.model
   and q.status in('scheduled','publishing','published')
   and (coalesce(q.published_at,q.scheduled_for) at time zone policy.timezone)::date=(a.scheduled_for at time zone policy.timezone)::date)>=policy.daily_limit then
   raise exception 'REPOST_AUTHORIZATION: daily posting limit reached';
  end if;
  if exists(select 1 from public.content_posts q where q.id<>p.id and q.user_id=p_user and q.destination=a.model
   and q.status in('scheduled','publishing','published') and q.scheduled_for between a.scheduled_for-interval '59 seconds' and a.scheduled_for+interval '59 seconds') then raise exception 'REPOST_AUTHORIZATION: slot already occupied'; end if;
  update public.content_posts set status='scheduled',scheduled_for=a.scheduled_for where id=p.id;
  insert into public.content_events(content_post_id,event_type,detail) values(p.id,'intentional_repost_scheduled',jsonb_build_object('authorization_id',a.id,'scheduled_for',a.scheduled_for));
 else raise exception 'REPOST_AUTHORIZATION: unknown operation'; end if;
 return jsonb_build_object('post_id',p.id,'scheduled_for',a.scheduled_for);
end $$;
create function public.model_repost_command(p_user uuid,p_action text,p_data jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
 if current_user not in('postgres','service_role') then raise exception 'REPOST_AUTHORIZATION: server only'; end if;
 return content_dedupe.model_repost_command(p_user,p_action,p_data);
end $$;
revoke all on function public.model_repost_command(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.model_repost_command(uuid,text,jsonb) to service_role;
revoke all on function content_dedupe.confirmed_publication(uuid,text),content_dedupe.reserve_repost(uuid,text),
 content_dedupe.guard_repost_identity(),content_dedupe.guard_repost_first_action(),content_dedupe.model_repost_command(uuid,text,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function content_dedupe.model_repost_command(uuid,text,jsonb) to service_role;
