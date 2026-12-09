package com.marketpilot.agentadapter.degrade;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.marketpilot.agentadapter.command.CommandService.Actor;
import com.marketpilot.agentadapter.command.CommandService.Command;
import com.marketpilot.agentadapter.command.CommandService.Result;
import com.marketpilot.agentadapter.command.TicketVerifier;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;

// 一键降级（design.md §补偿动作「活动降级 ↔ 恢复」）：降级 / 恢复走票据和幂等，同一时间只有一个窗口，到点自动恢复，回读看底座是否真的生效。
// 库和底座开关都用内存里的假实现
class DegradeServiceTest {
    private final AdapterProperties props = new AdapterProperties("t", "secret-1", null, null, 5, 500, null, null, null, List.of());
    private final TicketVerifier verifier = new TicketVerifier(props);
    private final AtomicLong now = new AtomicLong(1_000_000L);

    private FakeStore store;
    private FakeSwitch sw;
    private DegradeService svc;

    @BeforeEach
    void setUp() {
        store = new FakeStore();
        sw = new FakeSwitch();
        svc = new DegradeService(store, sw, verifier, 300, now::get);
    }

    @Test
    void 降级后底座返回活动已降级_五分钟后自动恢复() {
        Result r = on("degrade:on:1", "发奖金额配错，先止损");
        assertEquals("DONE", r.status());
        assertTrue(sw.open);
        assertEquals(true, r.detail().get("verified"));
        Map<String, Object> s = svc.status();
        assertEquals(true, s.get("degraded"));
        assertEquals(300L, s.get("remainingSec"));

        // 还没到点：不恢复
        now.addAndGet(299_000);
        svc.autoRestore();
        assertTrue(sw.open);

        now.addAndGet(1_000);
        svc.autoRestore();
        assertFalse(sw.open);
        Map<String, Object> after = svc.status();
        assertEquals(false, after.get("degraded"));
        @SuppressWarnings("unchecked")
        Map<String, Object> last = (Map<String, Object>) after.get("last");
        assertEquals("AUTO", last.get("closeReason"));
        assertEquals(DegradeService.AUTO, last.get("closedBy"));
    }

    @Test
    void 降级中再点降级被拒绝_不会叠加窗口() {
        on("degrade:on:1", "止损");
        Result r = on("degrade:on:2", "又点了一次");
        assertEquals("REJECTED", r.status());
        assertTrue(r.message().contains("已经在降级中"));
        assertEquals(1, store.windows.size());
    }

    @Test
    void 手动恢复_窗口结束_开关关闭() {
        Result r = on("degrade:on:1", "止损");
        long windowId = ((Number) r.detail().get("windowId")).longValue();
        Result off = off("degrade:off:" + windowId + ":a", windowId);
        assertEquals("DONE", off.status());
        assertFalse(sw.open);
        assertEquals(false, svc.status().get("degraded"));
        // 恢复之后可以重新降级
        assertEquals("DONE", on("degrade:on:2", "再降一次").status());
    }

    @Test
    void 恢复时窗口编号对不上就拒绝() {
        on("degrade:on:1", "止损");
        assertEquals("REJECTED", off("degrade:off:999:a", 999).status());
        assertTrue(sw.open);
    }

    @Test
    void 同一个幂等键重放返回第一次的结果_不重复执行() {
        Map<String, String> p = Map.of("reason", "止损");
        String ticket = sign(DegradeService.ON, "degrade:on:1", p);
        Result first = svc.execute(cmd(DegradeService.ON, "degrade:on:1", p, ticket));
        int sets = sw.sets;
        Result again = svc.execute(cmd(DegradeService.ON, "degrade:on:1", p, ticket));
        assertEquals("DONE", first.status());
        assertEquals("ALREADY_DONE", again.status());
        assertEquals(sets, sw.sets);
    }

    @Test
    void 没有票据或票据批的是别的命令_拒绝且不碰开关() {
        Map<String, String> p = Map.of("reason", "止损");
        assertThrows(ApiException.class, () -> svc.execute(cmd(DegradeService.ON, "degrade:on:1", p, null)));
        String forOff = sign(DegradeService.OFF, "degrade:on:1", p);
        assertThrows(ApiException.class, () -> svc.execute(cmd(DegradeService.ON, "degrade:on:1", p, forOff)));
        assertEquals(0, sw.sets);
        assertTrue(store.windows.isEmpty());
    }

    @Test
    void 开关打不开_命令失败_窗口立即结束() {
        sw.failSet = true;
        Result r = on("degrade:on:1", "止损");
        assertEquals("FAILED", r.status());
        assertEquals(false, svc.status().get("degraded"));
    }

    @Test
    void 到点恢复时底座暂时不通_窗口保持打开_下一轮再试() {
        on("degrade:on:1", "止损");
        now.addAndGet(300_000);
        sw.failSet = true;
        svc.autoRestore();
        assertTrue(sw.open);
        assertEquals(true, svc.status().get("degraded"));
        sw.failSet = false;
        svc.autoRestore();
        assertFalse(sw.open);
        assertEquals(false, svc.status().get("degraded"));
    }

    @Test
    void 开关写成功但探测还没看到降级_命令停在已受理() {
        sw.lagging = true;
        Result r = on("degrade:on:1", "止损");
        assertEquals("ACCEPTED", r.status());
        assertEquals(false, r.detail().get("verified"));
        // 窗口照样开着，到点照样恢复
        assertEquals(true, svc.status().get("degraded"));
    }

    @Test
    void 降级必须写原因() {
        assertThrows(ApiException.class, () -> svc.execute(cmd(DegradeService.ON, "degrade:on:1", Map.of("reason", " "), "x.y")));
    }

    // ---------- 工具 ----------

    private Result on(String key, String reason) {
        Map<String, String> p = Map.of("reason", reason);
        return svc.execute(cmd(DegradeService.ON, key, p, sign(DegradeService.ON, key, p)));
    }

    private Result off(String key, long windowId) {
        Map<String, String> p = Map.of("windowId", String.valueOf(windowId));
        return svc.execute(cmd(DegradeService.OFF, key, p, sign(DegradeService.OFF, key, p)));
    }

    private static Command cmd(String type, String key, Map<String, String> p, String ticket) {
        return new Command(type, p, key, ticket, false, new Actor("演示运营", "-", "-"));
    }

    private String sign(String type, String key, Map<String, String> p) {
        Map<String, Object> c = new LinkedHashMap<>();
        c.put("ticketId", "tk-" + key + "-" + type);
        c.put("type", type);
        c.put("idempotencyKey", key);
        c.put("payloadHash", TicketVerifier.payloadHash(p));
        c.put("approver", "演示运营");
        c.put("expiresAt", Instant.now().plusSeconds(300).toString());
        return verifier.sign(c);
    }

    // 底座开关：open 是底座里的真实状态；lagging 时探测一直看不到变化
    static class FakeSwitch implements DegradeSwitch {
        boolean open;
        boolean failSet;
        boolean lagging;
        int sets;

        @Override
        public void set(boolean v) {
            if (failSet) throw new IllegalStateException("连不上底座");
            sets++;
            open = v;
        }

        @Override
        public boolean awaitDegraded(boolean expected) {
            return !lagging && open == expected;
        }
    }

    // 库：窗口、幂等行、已用票据；唯一约束和事务回滚按真实表的行为模拟
    static class FakeStore implements DegradeStore {
        final List<Window> windows = new ArrayList<>();
        final Map<String, Map<String, Object>> commands = new HashMap<>();
        final Set<String> tickets = new HashSet<>();

        @Override
        public Map<String, Object> findCommand(String key) {
            return commands.get(key);
        }

        @Override
        public Window openWindow() {
            return windows.stream().filter(w -> w.closedAt() == null).findFirst().orElse(null);
        }

        @Override
        public Window lastClosed() {
            for (int i = windows.size() - 1; i >= 0; i--) if (windows.get(i).closedAt() != null) return windows.get(i);
            return null;
        }

        @Override
        public List<Window> expired(long t) {
            return windows.stream().filter(w -> w.closedAt() == null && w.expiresAt() <= t).toList();
        }

        @Override
        public long insertOn(String key, String type, String ticketId, String hash, String payload, String actor, String runId, String stepId,
                String reason, String openedBy, long openedAt, long expiresAt) {
            if (tickets.contains(ticketId) || commands.containsKey(key) || openWindow() != null) throw new DuplicateKeyException("dup");
            tickets.add(ticketId);
            commands.put(key, row(hash));
            long id = windows.size() + 1;
            windows.add(new Window(id, reason, openedBy, openedAt, expiresAt, null, null, null));
            return id;
        }

        @Override
        public void insertOff(String key, String type, String ticketId, String hash, String payload, String actor, String runId, String stepId) {
            if (tickets.contains(ticketId) || commands.containsKey(key)) throw new DuplicateKeyException("dup");
            tickets.add(ticketId);
            commands.put(key, row(hash));
        }

        private static Map<String, Object> row(String hash) {
            Map<String, Object> r = new HashMap<>();
            r.put("status", "ACCEPTED");
            r.put("payload_hash", hash);
            return r;
        }

        @Override
        public boolean close(long windowId, long closedAt, String closedBy, String closeReason) {
            for (int i = 0; i < windows.size(); i++) {
                Window w = windows.get(i);
                if (w.id() == windowId && w.closedAt() == null) {
                    windows.set(i, new Window(w.id(), w.reason(), w.openedBy(), w.openedAt(), w.expiresAt(), closedAt, closedBy, closeReason));
                    return true;
                }
            }
            return false;
        }

        @Override
        public void updateCommand(String key, String status, String resultJson, String error) {
            Map<String, Object> r = commands.get(key);
            r.put("status", status);
            r.put("result", resultJson);
            r.put("error", error);
        }

        @Override
        public void audit(String key, String type, String hash, String payload, String actor, String runId, boolean dryRun, String outcome, String message) {}
    }
}
