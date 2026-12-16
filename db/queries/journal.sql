-- name: CreateWorkJournalEntry :one
insert into work_journal_entries (
    project_id, agent_id, user_id, actor_kind, actor_name, kind, body
) values (
    sqlc.arg(project_id), sqlc.narg(agent_id), sqlc.narg(user_id),
    sqlc.arg(actor_kind), sqlc.arg(actor_name), sqlc.arg(kind), sqlc.arg(body)
) returning *;

-- name: ListWorkJournalEntries :many
select * from work_journal_entries
where project_id = sqlc.arg(project_id)
order by created_at desc, id desc
limit sqlc.arg(lim);

-- name: ListWorkJournalEntriesByKinds :many
select * from work_journal_entries
where project_id = sqlc.arg(project_id)
  and kind = any(sqlc.arg(kinds)::text[])
order by created_at desc, id desc
limit sqlc.arg(lim);

-- name: CountWorkJournalEntriesExcludingKinds :one
select count(*) from work_journal_entries
where project_id = sqlc.arg(project_id)
  and not (kind = any(sqlc.arg(kinds)::text[]));
