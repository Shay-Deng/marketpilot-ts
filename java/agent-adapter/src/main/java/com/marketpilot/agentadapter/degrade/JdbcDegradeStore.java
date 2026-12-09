package com.marketpilot.agentadapter.degrade;

import com.marketpilot.agentadapter.base.OwnDb;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Component;

// 降级窗口存在 agent-adapter 自己的库（agent_degrade_window）；幂等行、票据、审计和补发共用 agent_command / agent_ticket_used / agent_command_audit
// "同一时间只能有一个降级窗口"靠唯一索引：进行中的窗口 open_slot = 1，结束时置为 NULL（唯一索引允许多个 NULL）
@Component
public class JdbcDegradeStore implements DegradeStore {
    private static final Logger log = LoggerFactory.getLogger(JdbcDegradeStore.class);
    private static final String COLS = "id, reason, opened_by, opened_at_ms, expires_at_ms, closed_at_ms, closed_by, close_reason";
    private static final RowMapper<Window> ROW = (rs, i) -> new Window(rs.getLong("id"), rs.getString("reason"), rs.getString("opened_by"),
            rs.getLong("opened_at_ms"), rs.getLong("expires_at_ms"), (Long) rs.getObject("closed_at_ms"), rs.getString("closed_by"), rs.getString("close_reason"));

    private final OwnDb own;

    public JdbcDegradeStore(OwnDb own) {
        this.own = own;
    }

    @Override
    public Map<String, Object> findCommand(String key) {
        List<Map<String, Object>> r = own.jdbc().queryForList(
                "select status, payload_hash, cast(result as char) result, error from agent_command where idempotency_key = ?", key);
        return r.isEmpty() ? null : r.get(0);
    }

    @Override
    public Window openWindow() {
        List<Window> r = own.jdbc().query("select " + COLS + " from agent_degrade_window where open_slot = 1", ROW);
        return r.isEmpty() ? null : r.get(0);
    }

    @Override
    public Window lastClosed() {
        List<Window> r = own.jdbc().query("select " + COLS + " from agent_degrade_window where open_slot is null order by id desc limit 1", ROW);
        return r.isEmpty() ? null : r.get(0);
    }

    @Override
    public List<Window> expired(long now) {
        return own.jdbc().query("select " + COLS + " from agent_degrade_window where open_slot = 1 and expires_at_ms <= ?", ROW, now);
    }

    @Override
    public long insertOn(String key, String type, String ticketId, String hash, String payload, String actor, String runId, String stepId,
            String reason, String openedBy, long openedAt, long expiresAt) {
        Long id = own.tx().execute(s -> {
            own.jdbc().update("insert into agent_ticket_used (ticket_id) values (?)", ticketId);
            insertCommand(key, type, ticketId, hash, payload, actor, runId, stepId);
            own.jdbc().update("insert into agent_degrade_window (idempotency_key, reason, opened_by, opened_at_ms, expires_at_ms, open_slot) values (?, ?, ?, ?, ?, 1)",
                    key, reason, openedBy, openedAt, expiresAt);
            return own.jdbc().queryForObject("select id from agent_degrade_window where idempotency_key = ?", Long.class, key);
        });
        return id == null ? -1 : id;
    }

    @Override
    public void insertOff(String key, String type, String ticketId, String hash, String payload, String actor, String runId, String stepId) {
        own.tx().executeWithoutResult(s -> {
            own.jdbc().update("insert into agent_ticket_used (ticket_id) values (?)", ticketId);
            insertCommand(key, type, ticketId, hash, payload, actor, runId, stepId);
        });
    }

    private void insertCommand(String key, String type, String ticketId, String hash, String payload, String actor, String runId, String stepId) {
        own.jdbc().update("insert into agent_command (idempotency_key, command_type, ticket_id, payload_hash, payload, actor_user_id, run_id, step_id, dry_run, status) "
                + "values (?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACCEPTED')", key, type, ticketId, hash, payload, actor, runId, stepId);
    }

    @Override
    public boolean close(long windowId, long closedAt, String closedBy, String closeReason) {
        return own.jdbc().update("update agent_degrade_window set open_slot = null, closed_at_ms = ?, closed_by = ?, close_reason = ? where id = ? and open_slot = 1",
                closedAt, closedBy, closeReason, windowId) == 1;
    }

    @Override
    public void updateCommand(String key, String status, String resultJson, String error) {
        own.jdbc().update("update agent_command set status = ?, result = ?, error = ? where idempotency_key = ?", status, resultJson, error, key);
    }

    @Override
    public void audit(String key, String type, String hash, String payload, String actor, String runId, boolean dryRun, String outcome, String message) {
        try {
            own.jdbc().update("insert into agent_command_audit (idempotency_key, command_type, payload_hash, payload, actor_user_id, run_id, dry_run, outcome, message) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    key, type, hash, payload, actor, runId, dryRun ? 1 : 0, outcome, message == null ? null : message.substring(0, Math.min(500, message.length())));
        } catch (Exception e) {
            log.warn("写降级命令审计失败 {}", key, e);
        }
    }
}
