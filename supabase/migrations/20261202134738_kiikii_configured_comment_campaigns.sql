-- An optional verified username restricts a configured campaign to its test account.
alter table public.ig_comment_campaigns add column test_username text
  check(test_username is null or test_username ~ '^[a-z0-9._]{1,30}$');

create or replace function public.ig_comment_campaign_reserve(
  p_receiver text,p_media text,p_sender text,p_comment text,p_event_at timestamptz,p_username text,p_text text
) returns jsonb language plpgsql security invoker set search_path=public,pg_catalog as $$
declare dm public.ig_dm_redirect_settings; campaign public.ig_comment_campaigns;
  person public.ig_dm_redirect_contacts; v_hash text; outcome text;
begin
  -- Same first lock as the older responders; commits before the server's POST.
  select * into dm from public.ig_dm_redirect_settings where receiver_id=p_receiver and mode='off' for update;
  if not found then return '{"ignored":true}'; end if;
  select * into campaign from public.ig_comment_campaigns
    where user_id=dm.user_id and media_id=p_media and enabled
      and (test_username is null or test_username=lower(coalesce(p_username,''))) for update;
  if not found then return '{"ignored":true}'; end if;
  if not exists(select 1 from public.user_roles where user_id=dm.user_id and role in ('owner','cofounder')) then return '{"ignored":true}'; end if;
  if not exists(select 1 from public.content_posts p join public.content_publications v on v.content_post_id=p.id
    where p.id=campaign.content_post_id and p.user_id=dm.user_id and p.destination='kiikii' and p.status='published'
      and v.channel='reel' and v.status='published' and v.platform_media_id=campaign.media_id and v.published_ig_user_id=p_receiver) then return '{"ignored":true}'; end if;
  if p_sender is null or p_sender !~ '^[0-9]{1,40}$' or p_sender=p_receiver
    or p_comment is null or p_comment !~ '^[0-9]{1,40}$' or lower(coalesce(p_username,''))='kiikii.bat'
    or btrim(p_text) is distinct from campaign.trigger_text then return '{"ignored":true}'; end if;
  if p_event_at is null or p_event_at<campaign.starts_at or p_event_at<now()-interval '7 days'
    or p_event_at>now()+interval '5 minutes' then return '{"ignored":true}'; end if;
  v_hash:=encode(sha256(convert_to('comment:'||p_comment,'UTF8')),'hex');
  if exists(select 1 from public.ig_dm_redirect_receipts r where r.user_id=dm.user_id
    and (r.message_hash=v_hash or (r.campaign_media_id=p_media and r.sender_id=p_sender
      and r.status in ('reserved','sent','failed','uncertain')))) then return '{"duplicate":true}'; end if;
  insert into public.ig_dm_redirect_contacts(user_id,sender_id) values(dm.user_id,p_sender) on conflict do nothing;
  select * into person from public.ig_dm_redirect_contacts where user_id=dm.user_id and sender_id=p_sender for update;
  outcome:=case when person.opted_out or exists(select 1 from public.kiikii_converted_contacts held
    where held.user_id=dm.user_id and held.account_id=p_receiver and held.contact_id=p_sender
      and (held.opted_out or held.manual_hold)) then 'opted_out'
    when person.last_attempt_at>now()-interval '24 hours' then 'cooldown' else 'reserved' end;
  insert into public.ig_dm_redirect_receipts(user_id,message_hash,sender_id,event_at,variant,status,source,campaign_media_id,comment_id)
    values(dm.user_id,v_hash,p_sender,p_event_at,null,outcome,'comment',p_media,p_comment);
  if outcome='reserved' then
    update public.ig_dm_redirect_contacts set last_attempt_at=now() where user_id=dm.user_id and sender_id=p_sender;
  end if;
  update public.ig_comment_campaigns set last_verified_comment_at=now() where id=campaign.id;
  return jsonb_build_object('send',outcome='reserved','user_id',dm.user_id,'campaign_id',campaign.id,
    'message_hash',v_hash,'reply_text',case when outcome='reserved' then campaign.reply_text else null end);
end $$;
revoke all on function public.ig_comment_campaign_reserve(text,text,text,text,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.ig_comment_campaign_reserve(text,text,text,text,timestamptz,text,text) to service_role;

-- Generalize transport only: campaigns must still be explicitly configured for
-- a published Kiikii-owned reel. Does not insert/enable campaigns or change DM mode.
create or replace function public.ig_comment_campaign_poll_claim(p_worker_hash text)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare c public.ig_comment_campaigns; token uuid; last_poll timestamptz;
begin
  if p_worker_hash is null or p_worker_hash !~ '^[a-f0-9]{64}$' or not exists(
    select 1 from public.model_pipeline_settings where user_id='e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc' and worker_hash=p_worker_hash
  ) then return '{"authorized":false}'; end if;

  -- Keep the previous account-wide ceiling: one bounded poll per minute, with
  -- one in-flight lease. Adding campaigns must not multiply the send rate.
  if not pg_try_advisory_xact_lock(723141, 1) then
    return jsonb_build_object('authorized',true,'claimed',false,'reason','busy');
  end if;
  if exists(select 1 from public.ig_comment_campaigns
    where user_id='e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc' and poll_lease_until>now()) then
    return jsonb_build_object('authorized',true,'claimed',false,'reason','busy');
  end if;
  select * into c from public.ig_comment_campaigns campaign
    where campaign.user_id='e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc' and campaign.enabled and campaign.starts_at<=now()
      and exists(select 1 from public.ig_dm_redirect_settings s
        where s.user_id=campaign.user_id and s.receiver_id='17841416918437774' and s.mode='off')
      and exists(select 1 from public.user_roles r where r.user_id=campaign.user_id and r.role in('owner','cofounder'))
      and exists(select 1 from public.content_posts p join public.content_publications pub on pub.content_post_id=p.id
        where p.id=campaign.content_post_id and p.user_id=campaign.user_id and p.destination='kiikii' and p.status='published'
          and pub.channel='reel' and pub.status='published' and pub.platform_media_id=campaign.media_id
          and pub.published_ig_user_id='17841416918437774')
    order by campaign.poll_next_at, campaign.last_poll_at nulls first, campaign.created_at, campaign.id
    limit 1 for update skip locked;
  if not found then return jsonb_build_object('authorized',true,'claimed',false,'reason','paused'); end if;
  select max(last_poll_at) into last_poll from public.ig_comment_campaigns
    where user_id='e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc';
  if c.poll_next_at>now() or last_poll>now()-interval '1 minute' then
    return jsonb_build_object('authorized',true,'claimed',false,'reason','rate_limited','lastSuccessfulPollAt',c.last_poll_completed_at);
  end if;
  token:=gen_random_uuid();
  update public.ig_comment_campaigns set poll_lease_token=token,poll_lease_until=now()+interval '2 minutes',
    poll_next_at=now()+interval '1 minute',last_poll_at=now() where id=c.id;
  return jsonb_build_object('authorized',true,'claimed',true,'lease',token,'userId',c.user_id,
    'campaignId',c.id,'mediaId',c.media_id,'cursor',c.poll_cursor,'cursorHashes',c.poll_cursor_hashes);
end $$;
revoke all on function public.ig_comment_campaign_poll_claim(text) from public,anon,authenticated;
grant execute on function public.ig_comment_campaign_poll_claim(text) to service_role;

create or replace function public.ig_comment_campaign_poll_finish(p_lease uuid,p_cursor text,p_cursor_hashes text[],p_error text default null)
returns boolean language plpgsql security invoker set search_path=pg_catalog,public as $$
declare changed integer;
begin
  if length(p_cursor)>4096 or
    exists(select 1 from unnest(p_cursor_hashes) h where h !~ '^[a-f0-9]{64}$') or
    (p_error is not null and p_error not in('poll_failed','invalid_cursor','delivery_failed','invalid_campaign')) then raise exception 'Invalid poll result'; end if;
  update public.ig_comment_campaigns set
    poll_cursor=case when p_error is null or p_error='delivery_failed' then p_cursor when p_error='invalid_cursor' then null else poll_cursor end,
    poll_cursor_hashes=case when p_error is null or p_error='delivery_failed' then coalesce(p_cursor_hashes,'{}') when p_error='invalid_cursor' then '{}' else poll_cursor_hashes end,
    poll_lease_token=null,poll_lease_until=null,last_poll_error=p_error,
    last_poll_completed_at=case when p_error is null or p_error='delivery_failed' then now() else last_poll_completed_at end
    where user_id='e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc' and poll_lease_token=p_lease;
  get diagnostics changed=row_count;
  return changed=1;
end $$;
revoke all on function public.ig_comment_campaign_poll_finish(uuid,text,text[],text) from public,anon,authenticated;
grant execute on function public.ig_comment_campaign_poll_finish(uuid,text,text[],text) to service_role;
