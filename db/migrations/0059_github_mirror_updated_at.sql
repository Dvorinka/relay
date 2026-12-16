-- +goose Up
-- GitHub's source timestamp is the ordering primitive for mirror writes.
-- Webhooks and reconcile sweeps both carry it; atomic compare-and-update
-- prevents an older sweep snapshot from overwriting a newer live webhook.
alter table issues add column github_updated_at timestamptz;

-- +goose Down
alter table issues drop column if exists github_updated_at;
