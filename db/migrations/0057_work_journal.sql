-- +goose Up
-- Append-only per-project work journal. Rows snapshot actor kind/name so the
-- record stays meaningful after an agent or user is deleted.
create table work_journal_entries (
    id          uuid primary key default gen_random_uuid(),
    project_id  uuid not null references projects(id) on delete cascade,
    agent_id    uuid references agents(id) on delete set null,
    user_id     uuid references users(id) on delete set null,
    actor_kind  text not null check (actor_kind in ('agent', 'user')),
    actor_name  text not null,
    kind        text not null check (kind in (
        'note', 'work_started', 'work_finished',
        'review_submitted', 'review_resolved', 'todo_done'
    )),
    body        text not null check (char_length(body) between 1 and 1000),
    created_at  timestamptz not null default now()
);
create index work_journal_entries_project_idx
    on work_journal_entries (project_id, created_at desc);

-- +goose Down
drop table if exists work_journal_entries;
