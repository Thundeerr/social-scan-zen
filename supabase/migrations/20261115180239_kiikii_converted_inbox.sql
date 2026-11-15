-- Sending-disabled inbox foundation. No trigger, RPC or mode can send a DM.
-- Message bodies are private and may be purged without losing replay tombstones.
create table public.kiikii_converted_settings (
  account_id text primary key check (account_id = '17841416918437774'),
  user_id uuid not null unique references auth.users(id),
  mode text not null default 'off' check (mode in ('off', 'shadow')),
  updated_at timestamptz not null default now()
);
create table public.kiikii_converted_contacts (
  account_id text not null references public.kiikii_converted_settings(account_id),
  contact_id text not null check (contact_id ~ '^[0-9]{1,40}$' and contact_id <> account_id),
  user_id uuid not null references auth.users(id),
  latest_inbound_message_id text,
  latest_inbound_at bigint,
  last_outbound_at bigint,
  outbound_timestamp_unknown boolean not null default false,
  opted_out boolean not null default false,
  manual_hold boolean not null default false,
  delivery_uncertain boolean not null default false,
  -- Trusted operator/provider evidence only. Ingestion never writes these proofs.
  mapping jsonb,
  takeover jsonb,
  updated_at timestamptz not null default now(),
  primary key (account_id, contact_id)
);
create table public.kiikii_converted_messages (
  account_id text not null,
  message_id text not null check (length(message_id) between 1 and 2000),
  contact_id text not null,
  kind text not null check (kind in ('inbound', 'outbound', 'deleted')),
  message_at bigint,
  observed_at bigint not null check (observed_at > 0),
  text text check (text is null or length(text) <= 20000),
  text_truncated boolean not null,
  unsupported boolean not null,
  opt_out boolean not null,
  deleted boolean not null default false,
  received_at timestamptz not null default now(),
  draft_status text not null default 'pending' check (draft_status in ('pending','claimed','drafted','failed','held')),
  claim_token uuid,
  claim_at timestamptz,
  draft_text text check (draft_text is null or length(draft_text) <= 4000),
  draft_error text check (draft_error is null or length(draft_error) <= 100),
  primary key (account_id, message_id),
  foreign key (account_id, contact_id) references public.kiikii_converted_contacts(account_id, contact_id),
  check (not deleted or (text is null and draft_text is null))
);
create index kiikii_converted_messages_contact on public.kiikii_converted_messages(account_id,contact_id,message_at desc);
create index kiikii_converted_messages_pending on public.kiikii_converted_messages(account_id,received_at)
  where draft_status = 'pending';
create index kiikii_converted_contacts_mapped on public.kiikii_converted_contacts(account_id,latest_inbound_message_id)
  where mapping is not null and not opted_out and not manual_hold and not delivery_uncertain and not outbound_timestamp_unknown;
create index kiikii_converted_messages_retention on public.kiikii_converted_messages(received_at)
  where text is not null or draft_text is not null;
alter table public.kiikii_converted_settings enable row level security;
alter table public.kiikii_converted_contacts enable row level security;
alter table public.kiikii_converted_messages enable row level security;
revoke all on public.kiikii_converted_settings,public.kiikii_converted_contacts,public.kiikii_converted_messages from public,anon,authenticated;
grant all on public.kiikii_converted_settings,public.kiikii_converted_contacts,public.kiikii_converted_messages to service_role;

-- Lock the account before any contact, so retries/parallel batches have one
-- deterministic ordering. Ignore off/missing/ambiguous account configuration.
create function public.kiikii_converted_ingest(p_events jsonb)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare cfg public.kiikii_converted_settings; person public.kiikii_converted_contacts;
  previous public.kiikii_converted_messages; e jsonb; at_ms bigint; observed_ms bigint;
  inserted_count integer:=0; duplicate_count integer:=0; deleted_count integer:=0;
begin
  if jsonb_typeof(p_events) is distinct from 'array' or jsonb_array_length(p_events)>10000 then
    raise exception 'invalid inbox batch';
  end if;
  select * into cfg from public.kiikii_converted_settings where account_id='17841416918437774' for update;
  if not found or cfg.mode<>'shadow' then return '{"ignored":true}'; end if;
  if not exists(select 1 from public.user_roles where user_id=cfg.user_id and role in ('owner','cofounder'))
    or (select count(*) from public.ig_connections where destination='kiikii' and ig_user_id=cfg.account_id and status='active')<>1
    or not exists(select 1 from public.ig_connections where user_id=cfg.user_id and destination='kiikii'
      and ig_user_id=cfg.account_id and lower(ig_username)='kiikii.bat' and status='active') then
    return '{"ignored":true}';
  end if;
  for e in select value from jsonb_array_elements(p_events) loop
    if jsonb_typeof(e) is distinct from 'object' or e->>'accountId' is distinct from cfg.account_id
      or jsonb_typeof(e->'contactId') is distinct from 'string' or (e->>'contactId')!~'^[0-9]{1,40}$' or e->>'contactId'=cfg.account_id
      or jsonb_typeof(e->'messageId') is distinct from 'string' or length(e->>'messageId') not between 1 and 2000
      or e->>'kind' is null or e->>'kind' not in ('inbound','outbound','deleted')
      or jsonb_typeof(e->'observedAt') is distinct from 'number' or (e->>'observedAt')!~'^[1-9][0-9]{0,15}$'
      or (e->>'observedAt')::numeric>9007199254740991
      or jsonb_typeof(e->'textTruncated') is distinct from 'boolean'
      or jsonb_typeof(e->'unsupported') is distinct from 'boolean'
      or jsonb_typeof(e->'optOut') is distinct from 'boolean'
      or jsonb_typeof(e->'text') is null or jsonb_typeof(e->'text') not in ('string','null')
      or length(e->>'text')>20000 then raise exception 'invalid inbox event'; end if;
    at_ms:=null;
    if jsonb_typeof(e->'messageAt')='number' and (e->>'messageAt')~'^[1-9][0-9]{0,15}$'
      and (e->>'messageAt')::numeric<=9007199254740991 then at_ms:=(e->>'messageAt')::bigint;
    elsif jsonb_typeof(e->'messageAt') is distinct from 'null' then raise exception 'invalid inbox event time'; end if;
    observed_ms:=(e->>'observedAt')::bigint;
    insert into public.kiikii_converted_contacts(account_id,contact_id,user_id)
      values(cfg.account_id,e->>'contactId',cfg.user_id) on conflict do nothing;
    select * into person from public.kiikii_converted_contacts where account_id=cfg.account_id and contact_id=e->>'contactId' for update;
    if person.user_id<>cfg.user_id then raise exception 'inbox contact owner conflict'; end if;
    if e->>'kind'='inbound' and (e->>'optOut')::boolean then
      -- A delayed original STOP must still persist after its deletion arrived.
      update public.kiikii_converted_contacts set opted_out=true,updated_at=now()
        where account_id=cfg.account_id and contact_id=person.contact_id;
    end if;
    select * into previous from public.kiikii_converted_messages where account_id=cfg.account_id and message_id=e->>'messageId';
    if found then
      if previous.contact_id<>e->>'contactId' then raise exception 'inbox message identity conflict'; end if;
      if e->>'kind'='deleted' then
        update public.kiikii_converted_messages set deleted=true,text=null,draft_text=null,draft_status='held',draft_error='message_deleted'
          where account_id=cfg.account_id and message_id=previous.message_id;
        update public.kiikii_converted_contacts set manual_hold=true,updated_at=now()
          where account_id=cfg.account_id and contact_id=person.contact_id;
        deleted_count:=deleted_count+1;
      elsif not previous.deleted and (previous.kind is distinct from e->>'kind'
          or previous.message_at is distinct from at_ms
          or (previous.text is not null and previous.text is distinct from e->>'text')
          or previous.text_truncated is distinct from (e->>'textTruncated')::boolean
          or previous.unsupported is distinct from (e->>'unsupported')::boolean
          or previous.opt_out is distinct from (e->>'optOut')::boolean) then
        -- Never overwrite a message under an immutable ID. An inconsistent
        -- retry is a review condition, not a fresh message or a new draft.
        update public.kiikii_converted_contacts set manual_hold=true,updated_at=now()
          where account_id=cfg.account_id and contact_id=person.contact_id;
      end if;
      duplicate_count:=duplicate_count+1;
      continue;
    end if;
    insert into public.kiikii_converted_messages(account_id,message_id,contact_id,kind,message_at,observed_at,text,
      text_truncated,unsupported,opt_out,deleted,draft_status)
    values(cfg.account_id,e->>'messageId',person.contact_id,e->>'kind',at_ms,observed_ms,
      case when e->>'kind'='deleted' then null else e->>'text' end,
      (e->>'textTruncated')::boolean,(e->>'unsupported')::boolean,(e->>'optOut')::boolean,e->>'kind'='deleted',
      case when e->>'kind'='inbound' then 'pending' else 'held' end);
    inserted_count:=inserted_count+1;
    if e->>'kind'='inbound' then
      update public.kiikii_converted_contacts set
        opted_out=opted_out or (e->>'optOut')::boolean,
        manual_hold=manual_hold or at_ms is null or at_ms>observed_ms
          or coalesce(latest_inbound_at=at_ms and latest_inbound_message_id is distinct from e->>'messageId',false),
        latest_inbound_message_id=case when at_ms is not null and (latest_inbound_at is null or at_ms>latest_inbound_at)
          then e->>'messageId' else latest_inbound_message_id end,
        latest_inbound_at=case when at_ms is not null and (latest_inbound_at is null or at_ms>latest_inbound_at)
          then at_ms else latest_inbound_at end,
        updated_at=now() where account_id=cfg.account_id and contact_id=person.contact_id;
    elsif e->>'kind'='outbound' then
      update public.kiikii_converted_contacts set
        outbound_timestamp_unknown=outbound_timestamp_unknown or at_ms is null,
        manual_hold=manual_hold or at_ms is null or at_ms>observed_ms,
        last_outbound_at=case when at_ms is not null and (last_outbound_at is null or at_ms>last_outbound_at)
          then at_ms else last_outbound_at end,
        updated_at=now() where account_id=cfg.account_id and contact_id=person.contact_id;
    else
      update public.kiikii_converted_contacts set manual_hold=true,updated_at=now()
        where account_id=cfg.account_id and contact_id=person.contact_id;
      deleted_count:=deleted_count+1;
    end if;
  end loop;
  return jsonb_build_object('inserted',inserted_count,'duplicates',duplicate_count,'deleted',deleted_count);
end $$;

-- A claim authorizes one draft generation only. Never send or restart an
-- abandoned claim automatically: later inbound/echo/STOP can invalidate it.
create function public.kiikii_converted_claim_draft(p_account text,p_contact text,p_message text)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare cfg public.kiikii_converted_settings; person public.kiikii_converted_contacts;
  msg public.kiikii_converted_messages; proof jsonb; token uuid; now_ms bigint:=floor(extract(epoch from clock_timestamp())*1000);
begin
  select * into cfg from public.kiikii_converted_settings where account_id=p_account for update;
  if not found or cfg.mode<>'shadow' then return '{"claimed":false,"reason":"off"}'; end if;
  if not exists(select 1 from public.user_roles where user_id=cfg.user_id and role in ('owner','cofounder'))
    or (select count(*) from public.ig_connections where destination='kiikii' and ig_user_id=cfg.account_id and status='active')<>1
    or not exists(select 1 from public.ig_connections where user_id=cfg.user_id and destination='kiikii'
      and ig_user_id=cfg.account_id and lower(ig_username)='kiikii.bat' and status='active') then
    return '{"claimed":false,"reason":"account_unverified"}';
  end if;
  select * into person from public.kiikii_converted_contacts where account_id=p_account and contact_id=p_contact for update;
  if not found then return '{"claimed":false,"reason":"unknown_contact"}'; end if;
  if person.user_id<>cfg.user_id then return '{"claimed":false,"reason":"owner_conflict"}'; end if;
  select * into msg from public.kiikii_converted_messages where account_id=p_account and message_id=p_message and contact_id=p_contact for update;
  now_ms:=floor(extract(epoch from clock_timestamp())*1000);
  if not found or msg.draft_status<>'pending' then return '{"claimed":false,"reason":"not_pending"}'; end if;
  if person.opted_out or person.manual_hold or person.delivery_uncertain or person.outbound_timestamp_unknown
    or msg.deleted or msg.kind<>'inbound' or msg.unsupported or msg.text_truncated or coalesce(btrim(msg.text),'')=''
    or msg.message_at is null or msg.message_at>now_ms or msg.observed_at>now_ms or msg.message_at<=now_ms-86340000
    or person.latest_inbound_message_id is distinct from msg.message_id or person.latest_inbound_at is distinct from msg.message_at
    or person.last_outbound_at>=msg.message_at then return '{"claimed":false,"reason":"held"}'; end if;
  proof:=person.mapping;
  if proof is null or not (proof @> jsonb_build_object('accountId',p_account,'contactId',p_contact,'converted',true))
    or jsonb_typeof(proof->'verifiedAt') is distinct from 'number' or (proof->>'verifiedAt')!~'^[1-9][0-9]{0,15}$'
    or jsonb_typeof(proof->'expiresAt') is distinct from 'number' or (proof->>'expiresAt')!~'^[1-9][0-9]{0,15}$' then
    return '{"claimed":false,"reason":"unverified_converted_mapping"}';
  end if;
  if (proof->>'verifiedAt')::numeric>9007199254740991 or (proof->>'expiresAt')::numeric>9007199254740991
    or (proof->>'verifiedAt')::numeric>now_ms or (proof->>'expiresAt')::numeric<=now_ms
    or (proof->>'expiresAt')::numeric<=(proof->>'verifiedAt')::numeric then
    return '{"claimed":false,"reason":"unverified_converted_mapping"}';
  end if;
  token:=gen_random_uuid();
  update public.kiikii_converted_messages set draft_status='claimed',claim_token=token,claim_at=now()
    where account_id=p_account and message_id=p_message;
  return jsonb_build_object('claimed',true,'claim_token',token,'message',to_jsonb(msg),'contact',to_jsonb(person));
end $$;

-- Filter eligibility before the bound: arbitrary unmapped/older pending events
-- must not occupy every worker batch. Claims still recheck under account locks.
create function public.kiikii_converted_next_draft()
returns jsonb language plpgsql security invoker set search_path=public as $$
declare cfg public.kiikii_converted_settings; candidate record; result jsonb;
  now_ms bigint;
begin
  select * into cfg from public.kiikii_converted_settings where account_id='17841416918437774' for update;
  if not found or cfg.mode<>'shadow' then return '{"claimed":false,"reason":"off"}'; end if;
  now_ms:=floor(extract(epoch from clock_timestamp())*1000);
  for candidate in
    select m.contact_id,m.message_id from public.kiikii_converted_contacts c
    join public.kiikii_converted_messages m on m.account_id=c.account_id and m.contact_id=c.contact_id
      and m.message_id=c.latest_inbound_message_id
    where c.account_id=cfg.account_id and c.user_id=cfg.user_id
      and m.draft_status='pending' and m.kind='inbound' and not m.deleted and not m.unsupported and not m.text_truncated
      and coalesce(btrim(m.text),'')<>'' and m.message_at=c.latest_inbound_at
      and m.message_at>now_ms-86340000 and m.message_at<=now_ms and m.observed_at<=now_ms
      and (c.last_outbound_at is null or c.last_outbound_at<m.message_at)
      and not c.opted_out and not c.manual_hold and not c.delivery_uncertain and not c.outbound_timestamp_unknown
      and c.mapping @> jsonb_build_object('accountId',c.account_id,'contactId',c.contact_id,'converted',true)
      and case when jsonb_typeof(c.mapping->'verifiedAt')='number' and (c.mapping->>'verifiedAt')~'^[1-9][0-9]{0,15}$'
        then (c.mapping->>'verifiedAt')::numeric between 1 and now_ms else false end
      and case when jsonb_typeof(c.mapping->'expiresAt')='number' and (c.mapping->>'expiresAt')~'^[1-9][0-9]{0,15}$'
        then (c.mapping->>'expiresAt')::numeric>now_ms and (c.mapping->>'expiresAt')::numeric<=9007199254740991 else false end
    order by m.received_at,m.message_id limit 100
  loop
    result:=public.kiikii_converted_claim_draft(cfg.account_id,candidate.contact_id,candidate.message_id);
    if result->>'claimed'='true' then return result; end if;
  end loop;
  return '{"claimed":false,"reason":"no_eligible_message"}';
end $$;

create function public.kiikii_converted_finish_draft(p_account text,p_contact text,p_message text,p_claim uuid,p_text text,p_error text default null)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare cfg public.kiikii_converted_settings; person public.kiikii_converted_contacts; msg public.kiikii_converted_messages; proof jsonb;
  next_status text; now_ms bigint:=floor(extract(epoch from clock_timestamp())*1000);
begin
  if length(p_text)>4000 or (p_error is not null and p_error!~'^[a-z][a-z0-9_]{0,99}$') then raise exception 'invalid draft result'; end if;
  select * into cfg from public.kiikii_converted_settings where account_id=p_account for update;
  if not found then return '{"finished":false}'; end if;
  select * into person from public.kiikii_converted_contacts where account_id=p_account and contact_id=p_contact for update;
  if not found then return '{"finished":false}'; end if;
  select * into msg from public.kiikii_converted_messages where account_id=p_account and message_id=p_message and contact_id=p_contact for update;
  now_ms:=floor(extract(epoch from clock_timestamp())*1000);
  if not found or msg.draft_status<>'claimed' or msg.claim_token is distinct from p_claim then return '{"finished":false}'; end if;
  next_status:=case when p_error is not null or coalesce(btrim(p_text),'')='' then 'failed' else 'drafted' end;
  if p_error in ('review_age','review_opt_out','review_safety') then
    update public.kiikii_converted_contacts set manual_hold=true,
      opted_out=opted_out or p_error='review_opt_out',updated_at=now()
      where account_id=p_account and contact_id=p_contact;
    next_status:='held';
  end if;
  if cfg.mode<>'shadow' or person.opted_out or person.manual_hold or person.delivery_uncertain or person.outbound_timestamp_unknown
    or msg.deleted or person.latest_inbound_message_id is distinct from msg.message_id
    or person.latest_inbound_at is distinct from msg.message_at or person.last_outbound_at>=msg.message_at
    or msg.message_at is null or msg.message_at<=now_ms-86340000 then next_status:='held'; end if;
  if person.user_id<>cfg.user_id
    or not exists(select 1 from public.user_roles where user_id=cfg.user_id and role in ('owner','cofounder'))
    or (select count(*) from public.ig_connections where destination='kiikii' and ig_user_id=cfg.account_id and status='active')<>1
    or not exists(select 1 from public.ig_connections where user_id=cfg.user_id and destination='kiikii'
      and ig_user_id=cfg.account_id and lower(ig_username)='kiikii.bat' and status='active') then next_status:='held'; end if;
  proof:=person.mapping;
  if proof is null or not (proof @> jsonb_build_object('accountId',p_account,'contactId',p_contact,'converted',true))
    or jsonb_typeof(proof->'verifiedAt') is distinct from 'number' or (proof->>'verifiedAt')!~'^[1-9][0-9]{0,15}$'
    or jsonb_typeof(proof->'expiresAt') is distinct from 'number' or (proof->>'expiresAt')!~'^[1-9][0-9]{0,15}$' then
    next_status:='held';
  elsif (proof->>'verifiedAt')::numeric>9007199254740991 or (proof->>'expiresAt')::numeric>9007199254740991
    or (proof->>'verifiedAt')::numeric>now_ms or (proof->>'expiresAt')::numeric<=now_ms
    or (proof->>'expiresAt')::numeric<=(proof->>'verifiedAt')::numeric then next_status:='held'; end if;
  update public.kiikii_converted_messages set draft_status=next_status,
    draft_text=case when next_status='drafted' then p_text else null end,
    draft_error=case when p_error in ('review_age','review_opt_out','review_safety') then p_error
      when next_status='held' then 'state_changed' else p_error end
    where account_id=p_account and message_id=p_message;
  return jsonb_build_object('finished',true,'status',next_status);
end $$;

create function public.kiikii_converted_purge_text(p_limit integer default 1000)
returns integer language plpgsql security invoker set search_path=public as $$
declare affected integer;
begin
  if p_limit is null or p_limit<1 or p_limit>1000 then raise exception 'invalid purge limit'; end if;
  with expired as (
    select account_id,message_id from public.kiikii_converted_messages
    where received_at<now()-interval '30 days' and (text is not null or draft_text is not null)
    order by received_at limit p_limit for update skip locked
  ) update public.kiikii_converted_messages m set text=null,draft_text=null,draft_status='held',draft_error='text_expired'
    from expired e where m.account_id=e.account_id and m.message_id=e.message_id;
  get diagnostics affected=row_count;
  return affected;
end $$;
revoke all on function public.kiikii_converted_ingest(jsonb),public.kiikii_converted_claim_draft(text,text,text),public.kiikii_converted_next_draft(),
  public.kiikii_converted_finish_draft(text,text,text,uuid,text,text),public.kiikii_converted_purge_text(integer) from public,anon,authenticated;
grant execute on function public.kiikii_converted_ingest(jsonb),public.kiikii_converted_claim_draft(text,text,text),public.kiikii_converted_next_draft(),
  public.kiikii_converted_finish_draft(text,text,text,uuid,text,text),public.kiikii_converted_purge_text(integer) to service_role;
