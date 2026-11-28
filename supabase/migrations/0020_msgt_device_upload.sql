-- Publish validated MSGT to the website archive. The device list still uses the SGHF catalogue schema.
create or replace function public.moonshine_upload_publish(
  p_user_id   uuid,
  p_upload_id uuid,
  p_file_path text,
  p_title     text,
  p_level     text,
  p_time_ms   integer,
  p_is_tas    boolean,
  p_tags      text[],
  p_filename  text,
  p_validator text,
  p_fields    jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_upload public.moonshine_uploads;
  v_pub    record;
  v_index  jsonb;
begin
  select * into v_upload from public.moonshine_uploads
   where id = p_upload_id and user_id = p_user_id
   for update;
  if not found then
    return jsonb_build_object('error', 'not_found');
  end if;
  if v_upload.status = 'published' then
    return jsonb_build_object('result', 'already_published', 'ghost_id', v_upload.published_ghost_id);
  end if;
  if v_upload.status in ('awaiting_content', 'validated') and v_upload.expires_at < now() then
    update public.moonshine_uploads set status = 'expired', updated_at = now() where id = v_upload.id;
    return jsonb_build_object('error', 'upload_expired');
  end if;
  if v_upload.status <> 'validated' then
    return jsonb_build_object('error', 'not_validated', 'upload', public.moonshine_upload_json(v_upload));
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id and deleted_at is null) then
    return jsonb_build_object('error', 'invalid_token');
  end if;
  if p_file_path not like p_user_id::text || '/' || v_upload.ghost_id::text || '/%' then
    return jsonb_build_object('error', 'internal', 'detail', 'unexpected file path');
  end if;

  -- Someone may have published the same bytes since the session was opened.
  select * into v_pub from public.moonshine_find_published(v_upload.content_sha256, p_user_id);
  if v_pub.ghost_id is not null then
    if v_pub.owner_id <> p_user_id then
      return jsonb_build_object('error', 'duplicate_content', 'ghost_id', v_pub.ghost_id);
    end if;
    update public.moonshine_uploads
       set status = 'published', published_ghost_id = v_pub.ghost_id, published_at = now(), updated_at = now()
     where id = v_upload.id;
    return jsonb_build_object('result', 'already_published', 'ghost_id', v_pub.ghost_id, 'object_unused', true);
  end if;

  begin
    insert into public.ghosts (
      id, user_id, title, description, level, time_ms, file_path, original_filename,
      file_size, is_tas, moonshine_version, tags
    ) values (
      v_upload.ghost_id, p_user_id, p_title, v_upload.description, p_level, p_time_ms, p_file_path,
      p_filename, v_upload.byte_length, coalesce(p_is_tas, false), null, coalesce(p_tags, '{}')
    );
  exception
    when raise_exception then
      if sqlerrm = 'ghost_limit_reached' then
        return jsonb_build_object('error', 'ghost_limit_reached');
      end if;
      raise;
    when check_violation then
      return jsonb_build_object('error', 'invalid_request', 'detail', 'title, level or filename rejected by the archive');
  end;

  v_index := public.moonshine_index_put(
    v_upload.ghost_id, p_file_path, v_upload.byte_length, v_upload.content_sha256,
    case when p_validator = 'delfino-mstr-validator/1' then 'unsupported' else 'compatible' end,
    case when p_validator = 'delfino-mstr-validator/1' then 'unsupported_version' else 'ok' end,
    case when p_validator = 'delfino-mstr-validator/1' then 'MSGT archive file' else null end,
    p_validator, 'moonshine_api', p_fields
  );
  if v_index ? 'error' then
    raise exception 'moonshine_index_put failed: %', v_index;
  end if;

  update public.moonshine_uploads
     set status = 'published', published_ghost_id = v_upload.ghost_id,
         published_at = now(), updated_at = now()
   where id = v_upload.id;
  return jsonb_build_object('result', 'published', 'ghost_id', v_upload.ghost_id);
end;
$$;
