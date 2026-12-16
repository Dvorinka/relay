-- +goose Up
-- one optional routing owner per channel. The agent still needs its own
-- project grant; this column is a wake preference, not an access grant.
alter table conversations
  add column default_agent_id uuid references agents(id) on delete set null;

create index conversations_default_agent_idx
  on conversations(default_agent_id)
  where default_agent_id is not null;

-- +goose Down
drop index if exists conversations_default_agent_idx;
alter table conversations drop column if exists default_agent_id;
