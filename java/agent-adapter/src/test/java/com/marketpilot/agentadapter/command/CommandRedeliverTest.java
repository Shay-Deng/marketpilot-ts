package com.marketpilot.agentadapter.command;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.copilot.ConfigCommandService;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.invocation.InvocationOnMock;
import org.springframework.amqp.AmqpIOException;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;

// 补发投递失败后的重投（design.md §断点恢复 2、§命令信封）：
// 同一个幂等键，第一次没投进发奖队列（FAILED）的，带一张新的审批票据可以再投一次；已经投出去的照旧只返回第一次的结果。
// 数据库用内存里的假实现：只模拟 agent_command 一行、已用票据集合和事务回滚
class CommandRedeliverTest {
    private static final String KEY = "reissue:o1:101";
    private static final Map<String, String> PAYLOAD = Map.of("userId", "u1", "activityId", "100301", "orderId", "o1", "awardId", "101");

    private final AdapterProperties props = new AdapterProperties("t", "secret-1",
            new AdapterProperties.Base("jdbc:mysql://x", "ro", "ro", 2, 4, "Asia/Shanghai", "http://es", "send_award", "/tmp", "Asia/Shanghai"),
            null, 5, 500, null, null, null, List.of("user_credit_random"));
    private final TicketVerifier verifier = new TicketVerifier(props);

    // agent_command 里这个幂等键的那一行；null 表示还没有
    private Map<String, Object> row;
    private final Set<String> usedTickets = new HashSet<>();
    // 底座中奖记录的状态
    private String awardState = "create";
    // 发奖队列：前 failFirst 次投递抛错；投递成功时底座把中奖记录改成 completed
    private int failFirst = 0;
    private int sendAttempts = 0;
    private int delivered = 0;

    private CommandService service;

    @BeforeEach
    void setUp() {
        JdbcTemplate ownJdbc = mock(JdbcTemplate.class, this::ownSql);
        TransactionTemplate tx = mock(TransactionTemplate.class, this::transaction);
        OwnDb own = mock(OwnDb.class);
        when(own.jdbc()).thenReturn(ownJdbc);
        when(own.tx()).thenReturn(tx);

        JdbcTemplate shard = mock(JdbcTemplate.class, this::shardSql);
        JdbcTemplate cfg = mock(JdbcTemplate.class, this::configSql);
        BaseDb base = mock(BaseDb.class);
        when(base.shardOf(anyString())).thenReturn(shard);
        when(base.config()).thenReturn(cfg);
        when(base.table(anyString(), anyString())).thenReturn("user_award_record_001");

        HealthGate gate = mock(HealthGate.class);
        when(gate.check(anyString())).thenReturn(new HealthGate.Result(true, "发奖链路健康", Map.of()));

        RabbitTemplate rabbit = mock(RabbitTemplate.class);
        doAnswer(inv -> {
            sendAttempts++;
            if (sendAttempts <= failFirst) throw new AmqpIOException(new java.io.IOException("连接断开"));
            delivered++;
            awardState = "completed";
            return null;
        }).when(rabbit).convertAndSend(anyString(), anyString(), any(Object.class));

        service = new CommandService(base, own, verifier, gate, rabbit, props, mock(ConfigCommandService.class));
    }

    private String ticket(String ticketId) {
        Map<String, Object> c = new HashMap<>();
        c.put("ticketId", ticketId);
        c.put("type", "REISSUE_AWARD");
        c.put("idempotencyKey", KEY);
        c.put("payloadHash", TicketVerifier.payloadHash(PAYLOAD));
        c.put("approver", "ops-1");
        c.put("expiresAt", Instant.now().plusSeconds(600).toString());
        return verifier.sign(c);
    }

    private CommandService.Command command(String ticketId) {
        return new CommandService.Command("REISSUE_AWARD", PAYLOAD, KEY, ticket(ticketId), false, new CommandService.Actor("ops-1", "run-1", "step-1"));
    }

    @Test
    void 只有投递失败的命令可以重投() {
        assertTrue(CommandService.redeliverable("FAILED"));
        assertFalse(CommandService.redeliverable("ACCEPTED"));
        assertFalse(CommandService.redeliverable("DONE"));
        assertFalse(CommandService.redeliverable(null));
    }

    @Test
    void 投递失败后带新票重投_同一个幂等键再投一次并完成() {
        failFirst = 1;
        CommandService.Result first = service.execute(command("tk-1"));
        assertEquals("FAILED", first.status());
        assertEquals("FAILED", row.get("status"));

        CommandService.Result second = service.execute(command("tk-2"));
        assertEquals("DONE", second.status());
        assertEquals("DONE", row.get("status"));
        assertEquals("tk-2", row.get("ticket_id"));
        assertEquals(2, sendAttempts);
        assertEquals(1, delivered);
        assertEquals(Set.of("tk-1", "tk-2"), usedTickets);
    }

    @Test
    void 投递失败后拿旧票重放_拒绝且不投递_幂等行保持失败() {
        failFirst = 1;
        service.execute(command("tk-1"));

        ApiException e = assertThrows(ApiException.class, () -> service.execute(command("tk-1")));
        assertEquals("PERMISSION_DENIED", e.code());
        assertEquals(1, sendAttempts);
        // 事务回滚：FAILED → ACCEPTED 的更新不能留下
        assertEquals("FAILED", row.get("status"));
    }

    @Test
    void 重投又失败_仍是失败_还可以再重投() {
        failFirst = 2;
        service.execute(command("tk-1"));
        assertEquals("FAILED", service.execute(command("tk-2")).status());
        assertEquals("FAILED", row.get("status"));

        assertEquals("DONE", service.execute(command("tk-3")).status());
        assertEquals(3, sendAttempts);
        assertEquals(1, delivered);
    }

    @Test
    void 已经投出去的命令重放_只返回第一次的结果_不重投() {
        assertEquals("DONE", service.execute(command("tk-1")).status());

        CommandService.Result replay = service.execute(command("tk-2"));
        assertEquals("ALREADY_DONE", replay.status());
        assertEquals(1, sendAttempts);
        // 没走到验票，新票没有被消耗
        assertEquals(Set.of("tk-1"), usedTickets);
    }

    // ---------- 假的 agent_adapter 库 ----------
    private Object ownSql(InvocationOnMock inv) {
        String method = inv.getMethod().getName();
        Object[] raw = inv.getRawArguments();
        String sql = (String) raw[0];
        if (method.equals("queryForList") && sql.contains("from agent_command where")) {
            return row == null ? List.of() : List.of(new HashMap<>(row));
        }
        if (method.equals("queryForList") && sql.contains("from agent_award_hold")) return List.of();
        if (method.equals("update")) {
            Object[] args = (Object[]) raw[1];
            if (sql.startsWith("insert into agent_ticket_used")) {
                if (!usedTickets.add((String) args[0])) throw new DuplicateKeyException("ticket_id 重复");
                return 1;
            }
            if (sql.startsWith("insert into agent_command_audit")) return 1;
            if (sql.startsWith("insert into agent_command ")) {
                if (row != null) throw new DuplicateKeyException("idempotency_key 重复");
                row = new HashMap<>();
                row.put("status", "ACCEPTED");
                row.put("ticket_id", args[2]);
                row.put("payload_hash", args[3]);
                row.put("payload", args[4]);
                row.put("result", null);
                row.put("error", null);
                return 1;
            }
            if (sql.startsWith("update agent_command set status = 'ACCEPTED'") && sql.endsWith("and status = 'FAILED'")) {
                if (row == null || !"FAILED".equals(row.get("status"))) return 0;
                row.put("status", "ACCEPTED");
                row.put("error", null);
                row.put("ticket_id", args[0]);
                return 1;
            }
            if (sql.startsWith("update agent_command set status = ?")) {
                row.put("status", args[0]);
                row.put("result", args[1]);
                row.put("error", args[2]);
                return 1;
            }
        }
        throw new IllegalStateException("测试没预料到的 SQL：" + method + " " + sql);
    }

    // 事务：回调抛错就把幂等行和已用票据恢复到事务开始前
    @SuppressWarnings("unchecked")
    private Object transaction(InvocationOnMock inv) {
        Map<String, Object> rowBefore = row == null ? null : new HashMap<>(row);
        Set<String> ticketsBefore = new HashSet<>(usedTickets);
        TransactionStatus status = mock(TransactionStatus.class);
        try {
            if (inv.getMethod().getName().equals("executeWithoutResult")) {
                ((Consumer<TransactionStatus>) inv.getArgument(0)).accept(status);
                return null;
            }
            return ((TransactionCallback<Object>) inv.getArgument(0)).doInTransaction(status);
        } catch (RuntimeException e) {
            row = rowBefore;
            usedTickets.clear();
            usedTickets.addAll(ticketsBefore);
            throw e;
        }
    }

    // ---------- 假的底座库（只读） ----------
    private Object shardSql(InvocationOnMock inv) {
        String sql = (String) inv.getRawArguments()[0];
        if (sql.startsWith("select award_id, award_title, award_state, activity_id")) {
            Map<String, Object> r = new HashMap<>();
            r.put("award_id", 101);
            r.put("award_title", "随机积分");
            r.put("award_state", awardState);
            r.put("activity_id", 100301L);
            return List.of(r);
        }
        if (sql.startsWith("select award_state from")) return List.of(awardState);
        throw new IllegalStateException("测试没预料到的 SQL：" + sql);
    }

    private Object configSql(InvocationOnMock inv) {
        String sql = (String) inv.getRawArguments()[0];
        if (sql.startsWith("select award_key from award")) return List.of("user_credit_random");
        if (sql.startsWith("select award_config from award")) return "1,100";
        throw new IllegalStateException("测试没预料到的 SQL：" + sql);
    }
}
