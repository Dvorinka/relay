-- +goose Up
-- Per-repository provider so the GitHub client can sit beside GitLab/
-- Bitbucket implementations later in Phase 27. Every existing link is
-- GitHub, so the column defaults to 'github' and needs no backfill.
alter table repositories
  add column provider text not null default 'github';

-- +goose Down
alter table repositories drop column provider;
