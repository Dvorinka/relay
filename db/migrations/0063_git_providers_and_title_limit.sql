-- +goose Up
-- Allow mirrored external issue/PR titles longer than 200 chars (GitHub allows 256+ and
-- real production logs showed Dvorinka/Nothing_Modes#77 failing reconcile every 10 minutes).
alter table issues drop constraint if exists issues_title_check;
alter table issues add constraint issues_title_check check (length(trim(title)) between 1 and 500);

-- In-app encrypted credentials for non-GitHub git providers (GitLab, Bitbucket).
-- Env vars GITLAB_TOKEN / BITBUCKET_TOKEN remain the fallback when no row exists.
create table git_provider_settings (
    provider   text primary key check (provider in ('gitlab', 'bitbucket')),
    base_url   text not null default '',
    token_enc  bytea,
    enabled    boolean not null default false,
    updated_at timestamptz not null default now()
);

-- +goose Down
drop table if exists git_provider_settings;
update issues set title = left(trim(title), 200) where length(trim(title)) > 200;
alter table issues drop constraint if exists issues_title_check;
alter table issues add constraint issues_title_check check (length(trim(title)) between 1 and 200);
