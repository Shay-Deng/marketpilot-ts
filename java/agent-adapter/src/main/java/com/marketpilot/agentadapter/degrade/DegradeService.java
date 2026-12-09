package com.marketpilot.agentadapter.degrade;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.command.CommandService.Command;
import com.marketpilot.agentadapter.command.CommandService.Result;
import com.marketpilot.agentadapter.command.TicketVerifier;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

// 一键降级（design.md §补偿动作「活动降级 ↔ 恢复」、§命令信封）：运营在排查台的运营统计页点降级，底座的抽奖接口全部返回「活动已降级」
// 开关是底座自带的 DCC 降级开关（全站一个，不分活动），这里只补入口：
//   - 降级 / 恢复是一对命令，和补发一样走命令网关：白名单 → 参数 → 幂等 → 前置检查 → 验票 → 落幂等行 + 票据作废 → 执行 → 回读
//   - 每次降级最长 maxSeconds（默认 5 分钟），到点由这里的定时任务自动恢复，防止降级之后忘了恢复
//   - 回读：用探测抽奖确认底座真的在返回（或不再返回）「活动已降级」，不只看开关写没写成功
// 窗口记在自己的库里，进程重启后定时任务照样会恢复；恢复失败的窗口保持打开，下一轮再试
@Service
public class DegradeService {
    private static final Logger log = LoggerFactory.getLogger(DegradeService.class);
    private static final ObjectMapper JSON = new ObjectMapper();

    public static final String ON = "DEGRADE_ON";
    public static final String OFF = "DEGRADE_OFF";
    public static final Set<String> TYPES = Set.of(ON, OFF);
    public static final String AUTO = "auto-restore";

    private final DegradeStore store;
    private final DegradeSwitch sw;
    private final TicketVerifier tickets;
    private final int maxSeconds;
    private final LongSupplier clock;

    @Autowired
    public DegradeService(DegradeStore store, DegradeSwitch sw, TicketVerifier tickets, DegradeProperties props) {
        this(store, sw, tickets, props.maxSeconds() > 0 ? props.maxSeconds() : 300, System::currentTimeMillis);
    }

    // 单测用：可以换时钟
    DegradeService(DegradeStore store, DegradeSwitch sw, TicketVerifier tickets, int maxSeconds, LongSupplier clock) {
        this.store = store;
        this.sw = sw;
        this.tickets = tickets;
        this.maxSeconds = maxSeconds;
        this.clock = clock;
    }

    public Result execute(Command c) {
        Map<String, String> p = c.payload() == null ? Map.of() : c.payload();
        if (c.idempotencyKey() == null || c.idempotencyKey().isBlank()) throw ApiException.invalid("缺少幂等键");
        if (ON.equals(c.type())) {
            String reason = p.get("reason");
            if (reason == null || reason.isBlank() || reason.length() > 100) throw ApiException.invalid("降级要写原因（1～100 字）");
        } else if (!p.containsKey("windowId") || !p.get("windowId").matches("\\d{1,18}")) {
            throw ApiException.invalid("恢复要带降级窗口编号 windowId");
        }
        String hash = TicketVerifier.payloadHash(p);
        String payload = json(p);

        // 幂等：同一个键只执行一次，重放返回第一次的结果
        Map<String, Object> prev = store.findCommand(c.idempotencyKey());
        if (prev != null) {
            if (!hash.equals(prev.get("payload_hash"))) return reject(c, hash, payload, "幂等键已被另一组参数使用");
            String status = String.valueOf(prev.get("status"));
            Result r = new Result("DONE".equals(status) ? "ALREADY_DONE" : status, c.idempotencyKey(),
                    prev.get("error") != null ? String.valueOf(prev.get("error")) : "重复提交，返回第一次的结果", parseMap(prev.get("result")));
            store.audit(c.idempotencyKey(), c.type(), hash, payload, c.actor().userId(), c.actor().runId(), c.dryRun(), r.status(), r.message());
            return r;
        }

        // 前置检查（只读）
        DegradeStore.Window open = store.openWindow();
        if (ON.equals(c.type()) && open != null) {
            return reject(c, hash, payload, "已经在降级中（" + open.openedBy() + " 发起，还剩 " + remaining(open) + " 秒自动恢复）");
        }
        if (OFF.equals(c.type()) && (open == null || open.id() != Long.parseLong(p.get("windowId")))) {
            return reject(c, hash, payload, open == null ? "当前没有进行中的降级" : "降级窗口已经变了，请刷新后再恢复");
        }

        // 验票：试执行不需要票据
        TicketVerifier.Claims claims = null;
        if (!c.dryRun()) {
            try {
                claims = tickets.verify(c.approvalTicket(), c.type(), c.idempotencyKey(), p);
            } catch (ApiException e) {
                store.audit(c.idempotencyKey(), c.type(), hash, payload, c.actor().userId(), c.actor().runId(), false, "REJECTED", e.getMessage());
                throw e;
            }
        }
        if (c.dryRun()) {
            String msg = ON.equals(c.type()) ? "试执行通过：将降级 " + maxSeconds / 60 + " 分钟，到点自动恢复" : "试执行通过：将立即恢复";
            store.audit(c.idempotencyKey(), c.type(), hash, payload, c.actor().userId(), c.actor().runId(), true, "ACCEPTED", msg);
            return new Result("ACCEPTED", c.idempotencyKey(), msg, Map.of("maxSeconds", maxSeconds));
        }
        return ON.equals(c.type()) ? on(c, p, hash, payload, claims) : off(c, hash, payload, claims, open);
    }

    private Result on(Command c, Map<String, String> p, String hash, String payload, TicketVerifier.Claims tk) {
        long now = clock.getAsLong();
        long expires = now + maxSeconds * 1000L;
        long windowId;
        try {
            windowId = store.insertOn(c.idempotencyKey(), ON, tk.ticketId(), hash, payload, c.actor().userId(), c.actor().runId(), c.actor().stepId(),
                    p.get("reason"), tk.approver(), now, expires);
        } catch (DuplicateKeyException e) {
            // 并发：同一个键被抢先提交（按重放返回），或者别人刚开了降级窗口，或者票据用过了
            Map<String, Object> again = store.findCommand(c.idempotencyKey());
            if (again != null) return new Result("ALREADY_DONE", c.idempotencyKey(), "重复提交，返回第一次的结果", parseMap(again.get("result")));
            if (store.openWindow() != null) return reject(c, hash, payload, "已经在降级中");
            throw ApiException.denied("审批票据已经用过");
        }

        try {
            sw.set(true);
        } catch (RuntimeException e) {
            log.error("降级开关打开失败 {}", c.idempotencyKey(), e);
            // 开关没打开：窗口直接结束，命令记失败
            store.close(windowId, clock.getAsLong(), "system", "FAILED");
            store.updateCommand(c.idempotencyKey(), "FAILED", null, "打开降级开关失败：" + e.getMessage());
            store.audit(c.idempotencyKey(), ON, hash, payload, c.actor().userId(), c.actor().runId(), false, "FAILED", e.getMessage());
            return new Result("FAILED", c.idempotencyKey(), "打开降级开关失败：" + e.getMessage(), Map.of());
        }

        boolean verified = sw.awaitDegraded(true);
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("windowId", windowId);
        d.put("openedAt", Instant.ofEpochMilli(now).toString());
        d.put("expiresAt", Instant.ofEpochMilli(expires).toString());
        d.put("maxSeconds", maxSeconds);
        d.put("approver", tk.approver());
        d.put("verified", verified);
        // 开关写成功了但探测还没看到降级：窗口照样开着（到点会恢复），命令停在 ACCEPTED，状态接口能看到
        String status = verified ? "DONE" : "ACCEPTED";
        String msg = verified
                ? "已降级：底座抽奖接口现在返回「活动已降级」，" + maxSeconds / 60 + " 分钟后自动恢复"
                : "降级开关已打开，但探测抽奖还没返回「活动已降级」，请稍后查看状态";
        store.updateCommand(c.idempotencyKey(), status, json(d), verified ? null : msg);
        store.audit(c.idempotencyKey(), ON, hash, payload, c.actor().userId(), c.actor().runId(), false, status, msg);
        log.info("一键降级 window={} approver={} reason={} verified={}", windowId, tk.approver(), p.get("reason"), verified);
        return new Result(status, c.idempotencyKey(), msg, d);
    }

    private Result off(Command c, String hash, String payload, TicketVerifier.Claims tk, DegradeStore.Window w) {
        try {
            store.insertOff(c.idempotencyKey(), OFF, tk.ticketId(), hash, payload, c.actor().userId(), c.actor().runId(), c.actor().stepId());
        } catch (DuplicateKeyException e) {
            Map<String, Object> again = store.findCommand(c.idempotencyKey());
            if (again != null) return new Result("ALREADY_DONE", c.idempotencyKey(), "重复提交，返回第一次的结果", parseMap(again.get("result")));
            throw ApiException.denied("审批票据已经用过");
        }
        Restored r = restore(w, tk.approver(), "MANUAL");
        store.updateCommand(c.idempotencyKey(), r.status(), json(r.detail()), "DONE".equals(r.status()) ? null : r.message());
        store.audit(c.idempotencyKey(), OFF, hash, payload, c.actor().userId(), c.actor().runId(), false, r.status(), r.message());
        return new Result(r.status(), c.idempotencyKey(), r.message(), r.detail());
    }

    private record Restored(String status, String message, Map<String, Object> detail) {}

    // 关开关 → 回读 → 结束窗口。开关关不上时窗口保持打开，定时任务下一轮再试
    private Restored restore(DegradeStore.Window w, String by, String reason) {
        try {
            sw.set(false);
        } catch (RuntimeException e) {
            log.error("降级开关关闭失败 window={}", w.id(), e);
            return new Restored("FAILED", "关闭降级开关失败：" + e.getMessage() + "（到点后会自动重试）", Map.of("windowId", w.id()));
        }
        boolean verified = sw.awaitDegraded(false);
        long now = clock.getAsLong();
        boolean closedHere = store.close(w.id(), now, by, reason);
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("windowId", w.id());
        d.put("closedAt", Instant.ofEpochMilli(now).toString());
        d.put("closedBy", by);
        d.put("verified", verified);
        if (!closedHere) return new Restored("DONE", "这次降级已经结束了（可能刚被自动恢复）", d);
        return verified
                ? new Restored("DONE", "已恢复：底座抽奖接口不再返回「活动已降级」", d)
                : new Restored("ACCEPTED", "降级开关已关闭，但探测抽奖还在返回「活动已降级」，请稍后查看", d);
    }

    // 到点自动恢复：每 5 秒看一次。窗口记在库里，进程重启后照样恢复
    @Scheduled(fixedDelay = 5_000, initialDelay = 5_000)
    public void autoRestore() {
        try {
            for (DegradeStore.Window w : store.expired(clock.getAsLong())) {
                Restored r = restore(w, AUTO, "AUTO");
                String key = "degrade:auto:" + w.id();
                String payload = json(Map.of("windowId", String.valueOf(w.id())));
                store.audit(key, OFF, TicketVerifier.payloadHash(Map.of("windowId", String.valueOf(w.id()))), payload, AUTO, "-", false, r.status(), r.message());
                log.info("降级到点自动恢复 window={} status={} {}", w.id(), r.status(), r.message());
            }
        } catch (RuntimeException e) {
            log.warn("降级自动恢复这一轮失败，下一轮再试", e);
        }
    }

    // 当前状态：给运营页轮询，只读库，不碰底座
    public Map<String, Object> status() {
        Map<String, Object> s = new LinkedHashMap<>();
        long now = clock.getAsLong();
        DegradeStore.Window w = store.openWindow();
        s.put("degraded", w != null);
        s.put("maxSeconds", maxSeconds);
        s.put("now", Instant.ofEpochMilli(now).toString());
        if (w != null) {
            s.put("windowId", w.id());
            s.put("reason", w.reason());
            s.put("openedBy", w.openedBy());
            s.put("openedAt", Instant.ofEpochMilli(w.openedAt()).toString());
            s.put("expiresAt", Instant.ofEpochMilli(w.expiresAt()).toString());
            s.put("remainingSec", remaining(w));
        } else {
            DegradeStore.Window last = store.lastClosed();
            if (last != null) {
                Map<String, Object> l = new LinkedHashMap<>();
                l.put("windowId", last.id());
                l.put("reason", last.reason());
                l.put("openedBy", last.openedBy());
                l.put("openedAt", Instant.ofEpochMilli(last.openedAt()).toString());
                l.put("closedAt", last.closedAt() == null ? null : Instant.ofEpochMilli(last.closedAt()).toString());
                l.put("closedBy", last.closedBy());
                l.put("closeReason", last.closeReason());
                s.put("last", l);
            }
        }
        return s;
    }

    private long remaining(DegradeStore.Window w) {
        return Math.max(0, (w.expiresAt() - clock.getAsLong() + 999) / 1000);
    }

    private Result reject(Command c, String hash, String payload, String reason) {
        store.audit(c.idempotencyKey(), c.type(), hash, payload, c.actor().userId(), c.actor().runId(), c.dryRun(), "REJECTED", reason);
        return new Result("REJECTED", c.idempotencyKey(), reason, Map.of());
    }

    private static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseMap(Object s) {
        try {
            return s == null ? Map.of() : JSON.readValue(String.valueOf(s), Map.class);
        } catch (Exception e) {
            return Map.of();
        }
    }
}
