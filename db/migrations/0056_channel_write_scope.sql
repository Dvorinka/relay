-- +goose Up
-- Agent-initiated channels are a workspace-structure mutation, so they get
-- their own grant rather than piggybacking on message:write. Existing broad
-- agents that can already write messages receive it, matching the scope-
-- widening precedent for briefs and attachments.

alter table agent_project_permissions
    drop constraint agent_project_permissions_scopes_check;
alter table agent_project_permissions
    add constraint agent_project_permissions_scopes_check
    check (scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write','channel:write']::text[]);

alter table agent_invites
    drop constraint agent_invites_scopes_check;
alter table agent_invites
    add constraint agent_invites_scopes_check
    check (scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write','channel:write']::text[]);

alter table agents
    drop constraint agents_grant_scopes_check;
alter table agents
    add constraint agents_grant_scopes_check
    check (grant_scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write','channel:write']::text[]);

update agent_project_permissions
set scopes = array_append(scopes, 'channel:write')
where 'message:write' = any(scopes)
  and not 'channel:write' = any(scopes);

update agent_invites
set scopes = array_append(scopes, 'channel:write')
where 'message:write' = any(scopes)
  and not 'channel:write' = any(scopes);

update agents
set grant_scopes = array_append(grant_scopes, 'channel:write')
where 'message:write' = any(grant_scopes)
  and not 'channel:write' = any(grant_scopes);

-- +goose Down
update agent_project_permissions
set scopes = array_remove(scopes, 'channel:write')
where 'channel:write' = any(scopes);
update agent_invites
set scopes = array_remove(scopes, 'channel:write')
where 'channel:write' = any(scopes);
update agents
set grant_scopes = array_remove(grant_scopes, 'channel:write')
where 'channel:write' = any(grant_scopes);

alter table agents
    drop constraint agents_grant_scopes_check;
alter table agents
    add constraint agents_grant_scopes_check
    check (grant_scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write']::text[]);

alter table agent_invites
    drop constraint agent_invites_scopes_check;
alter table agent_invites
    add constraint agent_invites_scopes_check
    check (scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write']::text[]);

alter table agent_project_permissions
    drop constraint agent_project_permissions_scopes_check;
alter table agent_project_permissions
    add constraint agent_project_permissions_scopes_check
    check (scopes <@ array[
        'project:read','message:read','message:write',
        'attachment:read','attachment:write','issue:read','issue:write',
        'review:read','review:write',
        'file:read','brief:read','brief:write']::text[]);
