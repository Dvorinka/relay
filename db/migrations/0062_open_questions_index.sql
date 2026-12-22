-- +goose Up
-- "Your turn" asks for open agent questions on every page load; tagged rows
-- are a sliver of messages, so a partial index keeps that lookup tiny.
create index messages_needs_input_idx on messages (created_at)
  where 'needs-input' = any(tags);

-- +goose Down
drop index messages_needs_input_idx;
