package conversations

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/Dvorinka/relay/internal/db"
	"github.com/Dvorinka/relay/internal/events"
	"github.com/Dvorinka/relay/internal/mentions"
)

// ValidateDefaultAgent enforces the assignment boundary: routing may point
// only at an agent in the channel's workspace that can already read messages
// in the project. The column itself never widens access.
func ValidateDefaultAgent(ctx context.Context, q *db.Queries, projectID, agentID pgtype.UUID) error {
	inWorkspace, err := q.ProjectInAgentWorkspace(ctx, db.ProjectInAgentWorkspaceParams{
		ProjectID: projectID, AgentID: agentID,
	})
	if err != nil {
		return err
	}
	if !inWorkspace {
		return errors.New("default agent must belong to this workspace")
	}
	scopes, err := q.AgentScopeForProject(ctx, db.AgentScopeForProjectParams{
		ProjectID: projectID, AgentID: agentID,
	})
	if err != nil {
		return err
	}
	if !events.ScopeGranted(scopes, "message:read") {
		return errors.New("default agent needs message:read on this project")
	}
	return nil
}

// PublishAgentWakes emits point-to-point agent.wake frames for a newly posted
// message. Explicit agent mentions win over the channel default; neither path
// carries the body — ids only, then the recipient fetches through the normal
// scoped read path. Delivery is rechecked against message:read at publish time
// because a grant may have been revoked after the channel default was set.
func PublishAgentWakes(ctx context.Context, q *db.Queries, hub *events.Hub,
	conv db.Conversation, messageID pgtype.UUID, refs []mentions.Ref,
	authorAgentID pgtype.UUID, silent bool) {
	if hub == nil {
		return
	}
	// Threads inherit routing from the channel they were opened under. Support
	// intake depends on this: keyed follow-ups live in ticket threads, not in
	// the parent channel row itself.
	routingConv := conv
	if conv.Kind == "thread" {
		if tr, err := q.GetThread(ctx, conv.ID); err == nil {
			if parent, err := q.GetConversationByID(ctx, tr.ParentConversationID); err == nil {
				routingConv = parent
			}
		}
	}
	if conv.AgentsBlocked || routingConv.AgentsBlocked {
		return
	}
	targets := map[uuid.UUID]string{}
	for _, ref := range refs {
		if ref.Kind != "agent" || !ref.Found || ref.ID == "" {
			continue
		}
		id, err := uuid.Parse(ref.ID)
		if err == nil {
			targets[id] = "mention"
		}
	}
	// A default agent is the fallback for unaddressed channel traffic. An
	// explicit agent mention — even one whose grant is later found missing —
	// means the sender already chose the recipient, so the default stays out.
	if len(targets) == 0 && !silent && routingConv.Kind == "channel" && routingConv.DefaultAgentID.Valid {
		targets[uuid.UUID(routingConv.DefaultAgentID.Bytes)] = "default"
	}
	if authorAgentID.Valid {
		delete(targets, uuid.UUID(authorAgentID.Bytes))
	}
	if len(targets) == 0 {
		return
	}
	pid := uuid.UUID(conv.ProjectID.Bytes)
	for target, reason := range targets {
		scopes, err := q.AgentScopeForProject(ctx, db.AgentScopeForProjectParams{
			ProjectID: conv.ProjectID,
			AgentID:   pgtype.UUID{Bytes: target, Valid: true},
		})
		if err != nil || !events.ScopeGranted(scopes, "message:read") {
			continue
		}
		agentID := target
		hub.Publish(events.Event{
			Type:          "agent.wake",
			ProjectID:     pid,
			TargetAgentID: &agentID,
			Data: map[string]any{
				"agent_id":        target.String(),
				"message_id":      messageID.String(),
				"conversation_id": conv.ID.String(),
				"reason":          reason,
			},
		})
	}
}
