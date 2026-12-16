-- +goose Up
-- Generic inbound-hook payload mapping: a small JSON object maps Relay
-- intake fields to dot paths inside third-party webhook payloads. Empty
-- object preserves the legacy direct {message|text|body} contract.
alter table inbound_hooks
  add column payload_map jsonb not null default '{}'::jsonb;

-- +goose Down
alter table inbound_hooks drop column payload_map;
