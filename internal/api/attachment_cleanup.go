package api

import (
	"context"
	"log/slog"
	"time"
)

func (s *Server) CleanupOrphanAttachments(ctx context.Context) error {
	rows, err := s.db.Pool.Query(ctx, `
		SELECT a.id
		FROM attachments a
		WHERE a.created_at < NOW() - INTERVAL '10 minutes'
		  AND NOT EXISTS (
		      SELECT 1 FROM cells c
		      WHERE c.notebook_id = a.notebook_id
		        AND c.source LIKE '%' || a.id::text || '%'
		  )
	`)
	if err != nil {
		return err
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			slog.Warn("attachment cleanup: scan", "error", err)
			continue
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	cleaned := 0
	for _, id := range ids {
		if err := s.store.Delete(id); err != nil {
			slog.Warn("attachment cleanup: delete storage", "id", id, "error", err)
		}
		if _, err := s.db.Pool.Exec(ctx, `DELETE FROM attachments WHERE id = $1`, id); err != nil {
			slog.Warn("attachment cleanup: delete db", "id", id, "error", err)
			continue
		}
		cleaned++
	}

	slog.Info("attachment cleanup complete", "removed", cleaned)
	return nil
}

func (s *Server) StartBackgroundJobs(ctx context.Context) {
	go s.BackfillDemoConnectors(ctx)
	go func() {
		ticker := time.NewTicker(1 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := s.CleanupOrphanAttachments(ctx); err != nil {
					slog.Warn("attachment cleanup: background cycle", "error", err)
				}
			}
		}
	}()
	go func() {
		ticker := time.NewTicker(1 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if s.oauth != nil {
					if err := s.oauth.Cleanup(ctx); err != nil {
						slog.Warn("oauth cleanup: background cycle", "error", err)
					}
				}
			}
		}
	}()
	s.startConnPoolIdleLoop(ctx)
	s.startWarehouseReconcileLoop(ctx)
	s.startWarehouseInvalidationSubscriber(ctx)
	// Every replica must apply an admin stop to the runs it holds: the stop
	// handler persists the intent and broadcasts it, and the pod holding the
	// run learns about it from this subscription (the heartbeat is only the
	// backstop for a lost broadcast). Started here, next to the other
	// process-lifetime loops, and stopped by Server.Close.
	s.agentEngine.StartAdminCancelSubscriber(ctx)
}
