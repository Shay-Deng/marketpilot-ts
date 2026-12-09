package com.marketpilot.agentadapter.command;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.copilot.ConfigCommandService;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;

// 命令网关（设计 §命令信封、§补发的前置条件、§断点恢复 2、决策表 #6）。
// 执行顺序：白名单 → 参数 → 幂等表（重放直接返回第一次的结果）→ 前置检查（只读）→ 验票 → 健康门禁 → 落幂等行 + 票据作废 → 执行 → 回读核对
// 例外：第一次没投进发奖队列（FAILED）的命令不按重放返回，带一张新的审批票据可以用同一个幂等键再投一次，其余步骤照走
// 只有真正执行了的命令才占幂等键；被拒绝、试执行、已到账这些结果只写审计表，否则一个错误请求就能占住键、挡掉之后合法的审批
// 唯一开放的写命令：REISSUE_AWARD（补发奖品）。执行方式是往底座已有的发奖队列投一条与底座格式相同的消息，
// 由底座自己的发奖消费者调用已有的 AwardService 发奖——不绕过底座的状态机，底座"中奖记录 create → completed"的条件更新保证不会重复发。
// 同一笔奖品可能同时有三条消息：积压的原消息、底座补偿任务重发的消息、这里的补发消息。所以只放行底座发放本身幂等的奖品类型
// （agent.reissue-award-keys），其余类型重复投递会重复发放，前置检查直接拒绝、转人工
@Service
public class CommandService {
    private static final Logger log = LoggerFactory.getLogger(CommandService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final String REISSUE_AWARD = "REISSUE_AWARD";

    private final BaseDb base;
    private final OwnDb own;
    private final TicketVerifier tickets;
    private final HealthGate health;
    private final RabbitTemplate rabbit;
    private final AdapterProperties props;
    private final ConfigCommandService config;

    public CommandService(BaseDb base, OwnDb own, TicketVerifier tickets, HealthGate health, RabbitTemplate rabbit, AdapterProperties props,
            ConfigCommandService config) {
        this.config = config;
        this.base = base;
        this.own = own;
        this.tickets = tickets;
        this.health = health;
        this.rabbit = rabbit;
        this.props = props;
    }

    public record Actor(String userId, String runId, String stepId) {}

    public record Command(String type, Map<String, String> payload, String idempotencyKey, String approvalTicket, boolean dryRun, Actor actor) {}

    // status 与 contracts 的 CommandStatus 一致：ACCEPTED / DONE / ALREADY_DONE / REJECTED / FAILED
    public record Result(String status, String idempotencyKey, String message, Map<String, Object> detail) {}

    // 奖品类型不能自动补发的原因；能补发返回 null。纯函数，单测直接测
    static String reissueBlockReason(String awardKey, List<String> allowed) {
        if (awardKey == null) return "奖品配置里找不到这个奖品，不补发";
        if (allowed == null || !allowed.contains(awardKey)) {
            return "奖品类型 " + awardKey + " 的发放不幂等（底座每收到一条发奖消息就发一次、也不回写到账状态），"
                    + "补发可能和底座的补偿任务重复发放，不能自动补发，请人工核实后处理";
        }
        return null;
    }

    // 上一次的状态能不能重投：FAILED 只在消息没投进发奖队列时写入，可以再投；
    // ACCEPTED / DONE 的消息已经投出去了，重放只返回第一次的结果
    static boolean redeliverable(String prevStatus) {
        return "FAILED".equals(prevStatus);
    }

    public Result execute(Command c) {
        // Copilot 的配置命令单独处理（plan-phase2.md M11），补发的流程不变
        if (ConfigCommandService.TYPES.contains(c.type())) return config.execute(c);
        if (!REISSUE_AWARD.equals(c.type())) throw ApiException.invalid("命令 " + c.type() + " 不在白名单里（当前开放 REISSUE_AWARD 和 Copilot 的配置命令）");
        Map<String, String> p = c.payload();
        for (String f : List.of("userId", "activityId", "orderId", "awardId")) {
            if (p == null || p.get(f) == null || p.get(f).isBlank()) throw ApiException.invalid("payload 缺少 " + f);
        }
        if (c.idempotencyKey() == null || c.idempotencyKey().isBlank()) throw ApiException.invalid("缺少幂等键");
        String hash = TicketVerifier.payloadHash(p);

        // 幂等：同一个键只执行一次；参数变了就拒绝，不覆盖
        Map<String, Object> prev = findCommand(c.idempotencyKey());
        boolean redeliver = false;
        if (prev != null) {
            if (!hash.equals(prev.get("payload_hash"))) return reject(c, hash, "幂等键已被另一组参数使用");
            redeliver = redeliverable((String) prev.get("status"));
            if (!redeliver) {
                Result replayed = refresh(c.idempotencyKey(), prev, true);
                audit(c, hash, replayed.status(), replayed.message());
                return replayed;
            }
            // 上一次投递失败：往下重走前置检查、验票、健康门禁，再投一次。
            // 重投是安全的：只放行底座发放幂等的奖品类型，就算上次的消息其实到了队列，也会被条件更新挡掉
        }

        // 前置检查：中奖记录必须存在且还没到账
        String userId = p.get("userId");
        List<Map<String, Object>> rec = base.shardOf(userId).queryForList(
                "select award_id, award_title, award_state, activity_id from " + base.table("user_award_record", userId)
                        + " where user_id = ? and order_id = ?", userId, p.get("orderId"));
        if (rec.isEmpty()) return reject(c, hash, "找不到中奖记录：用户 " + userId + " 订单 " + p.get("orderId"));
        Map<String, Object> r = rec.get(0);
        if (!String.valueOf(r.get("award_id")).equals(p.get("awardId")) || !String.valueOf(r.get("activity_id")).equals(p.get("activityId"))) {
            return reject(c, hash, "中奖记录的奖品或活动与命令不一致");
        }
        if ("completed".equals(r.get("award_state"))) {
            return done(c, hash, "ALREADY_DONE", "该奖品已经到账，无需补发", Map.of("awardState", "completed"));
        }
        // 只补发底座发放幂等的奖品类型：重复消息会被条件更新挡掉；别的类型重复投递就是重复发放
        List<String> keys = base.config().queryForList("select award_key from award where award_id = ?", String.class, Integer.parseInt(p.get("awardId")));
        String awardKey = keys.isEmpty() ? null : keys.get(0);
        String notReissuable = reissueBlockReason(awardKey, props.reissueAwardKeys());
        if (notReissuable != null) return reject(c, hash, notReissuable);
        // 风控状态优先（设计 §结论冲突时听谁的）：待复核、被驳回的一律不补
        List<String> hold = own.jdbc().queryForList(
                "select status from agent_award_hold where order_id = ? and award_id = ?", String.class, p.get("orderId"), Integer.parseInt(p.get("awardId")));
        if (!hold.isEmpty() && !"RELEASED".equals(hold.get(0))) {
            return reject(c, hash, "该奖品在待发放表里状态为 " + hold.get(0) + "，风控状态优先，不补发");
        }

        // 验票：dry-run 不需要票据（只校验，不落库）
        TicketVerifier.Claims claims = null;
        if (!c.dryRun()) {
            try {
                claims = tickets.verify(c.approvalTicket(), c.type(), c.idempotencyKey(), p);
            } catch (ApiException e) {
                audit(c, hash, "REJECTED", e.getMessage());
                throw e;
            }
        }

        HealthGate.Result gate = health.check(p.get("orderId"));
        if (!gate.passed()) {
            audit(c, hash, "REJECTED", "健康门禁未通过：" + gate.reason());
            return new Result("REJECTED", c.idempotencyKey(), "健康门禁未通过：" + gate.reason(), gate.detail());
        }
        if (c.dryRun()) {
            Map<String, Object> d = new LinkedHashMap<>(gate.detail());
            d.put("awardTitle", r.get("award_title"));
            audit(c, hash, "ACCEPTED", "试执行通过");
            return new Result("ACCEPTED", c.idempotencyKey(), "试执行通过：将补发「" + r.get("award_title") + "」；" + gate.reason(), d);
        }

        final TicketVerifier.Claims tk = claims;
        if (redeliver) {
            // 重投：幂等行 FAILED → ACCEPTED 的条件更新 + 作废新票据，同一个事务。
            // 并发重投只有一个能更新到 1 行；票据已经用过（拿旧票重放）就整个回滚，幂等行保持 FAILED
            Integer claimed;
            try {
                claimed = own.tx().execute(s -> {
                    int n = own.jdbc().update("update agent_command set status = 'ACCEPTED', error = null, ticket_id = ? where idempotency_key = ? and status = 'FAILED'",
                            tk.ticketId(), c.idempotencyKey());
                    if (n == 1) own.jdbc().update("insert into agent_ticket_used (ticket_id) values (?)", tk.ticketId());
                    return n;
                });
            } catch (DuplicateKeyException e) {
                audit(c, hash, "REJECTED", "重投被拒：审批票据已经用过");
                throw ApiException.denied("审批票据已经用过；上一次投递失败，重投需要重新审批");
            }
            if (claimed == null || claimed != 1) {
                // 被并发的另一次重投抢先：按重放返回它的状态
                Map<String, Object> again = findCommand(c.idempotencyKey());
                if (again != null) return refresh(c.idempotencyKey(), again, true);
                throw ApiException.notFound("没有这个命令：" + c.idempotencyKey());
            }
            return deliver(c, hash, r, tk, true);
        }
        // 落幂等行 + 作废票据，同一个事务；并发重复提交时唯一键冲突，按重放处理
        try {
            own.tx().executeWithoutResult(s -> {
                own.jdbc().update("insert into agent_ticket_used (ticket_id) values (?)", tk.ticketId());
                own.jdbc().update("insert into agent_command (idempotency_key, command_type, ticket_id, payload_hash, payload, actor_user_id, run_id, step_id, dry_run, status) "
                                + "values (?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACCEPTED')",
                        c.idempotencyKey(), c.type(), tk.ticketId(), hash, json(p), c.actor().userId(), c.actor().runId(), c.actor().stepId());
            });
        } catch (DuplicateKeyException e) {
            Map<String, Object> again = findCommand(c.idempotencyKey());
            if (again != null) return refresh(c.idempotencyKey(), again, true);
            throw ApiException.denied("审批票据已经用过");
        }
        return deliver(c, hash, r, tk, false);
    }

    // 执行 + 回读核对；第一次投递和重投共用。调用前幂等行已经是 ACCEPTED
    private Result deliver(Command c, String hash, Map<String, Object> r, TicketVerifier.Claims tk, boolean redeliver) {
        Map<String, String> p = c.payload();
        String userId = p.get("userId");
        // 执行：按底座 SendAwardMessageEvent 的格式投递到发奖队列
        String awardConfig = base.config().queryForObject("select award_config from award where award_id = ?", String.class, Integer.parseInt(p.get("awardId")));
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("userId", userId);
        data.put("orderId", p.get("orderId"));
        data.put("awardId", Integer.parseInt(p.get("awardId")));
        data.put("awardTitle", r.get("award_title"));
        data.put("awardConfig", awardConfig);
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("id", String.valueOf(ThreadLocalRandom.current().nextLong(10_000_000_000L, 99_999_999_999L)));
        msg.put("timestamp", System.currentTimeMillis());
        msg.put("data", data);
        try {
            rabbit.convertAndSend("", props.base().sendAwardQueue(), json(msg));
        } catch (Exception e) {
            log.error("补发消息投递失败 {}", c.idempotencyKey(), e);
            update(c.idempotencyKey(), "FAILED", null, "投递失败：" + e.getMessage());
            return new Result("FAILED", c.idempotencyKey(), "投递到发奖队列失败：" + e.getMessage(), Map.of());
        }
        audit(c, hash, "ACCEPTED", redeliver ? "重投：已投递" : "已投递");
        log.info("补发已投递 key={} user={} order={} approver={} redeliver={}", c.idempotencyKey(), userId, p.get("orderId"), tk.approver(), redeliver);

        // 回读核对：最多等 8 秒看中奖记录是否变成 completed
        for (int i = 0; i < 16; i++) {
            if (delivered(userId, p.get("orderId"))) {
                Map<String, Object> d = Map.of("awardState", "completed", "verifiedAt", Instant.now().toString(), "approver", tk.approver());
                update(c.idempotencyKey(), "DONE", d, null);
                return new Result("DONE", c.idempotencyKey(), "补发完成，回读核对：中奖记录已变为 completed（已到账）", d);
            }
            sleep(500);
        }
        return new Result("ACCEPTED", c.idempotencyKey(), "已投递到发奖队列，底座还没处理完；稍后查询命令状态", Map.of("approver", tk.approver()));
    }

    // 查命令状态；ACCEPTED 的会再回读一次中奖记录
    public Result status(String idempotencyKey) {
        Result cfg = config.status(idempotencyKey);
        if (cfg != null) return cfg;
        Map<String, Object> row = findCommand(idempotencyKey);
        if (row == null) throw ApiException.notFound("没有这个命令：" + idempotencyKey);
        return refresh(idempotencyKey, row, false);
    }

    private Result refresh(String key, Map<String, Object> row, boolean replay) {
        String status = (String) row.get("status");
        Map<String, Object> detail = parseMap((String) row.get("result"));
        if ("ACCEPTED".equals(status)) {
            JsonNode p = parse((String) row.get("payload"));
            if (delivered(p.path("userId").asText(), p.path("orderId").asText())) {
                detail = Map.of("awardState", "completed", "verifiedAt", Instant.now().toString());
                update(key, "DONE", detail, null);
                status = "DONE";
            }
        }
        // 重放：第一次已经完成的返回 ALREADY_DONE，其余原样返回第一次的状态
        String out = replay && "DONE".equals(status) ? "ALREADY_DONE" : status;
        String msg = row.get("error") != null ? (String) row.get("error") : replay ? "重复提交，返回第一次的结果" : "命令状态";
        return new Result(out, key, msg, detail);
    }

    private boolean delivered(String userId, String orderId) {
        List<String> s = base.shardOf(userId).queryForList(
                "select award_state from " + base.table("user_award_record", userId) + " where user_id = ? and order_id = ?", String.class, userId, orderId);
        return !s.isEmpty() && "completed".equals(s.get(0));
    }

    private Result reject(Command c, String hash, String reason) {
        return done(c, hash, "REJECTED", reason, Map.of());
    }

    // 没有执行的结果只记审计，不占幂等键
    private Result done(Command c, String hash, String status, String message, Map<String, Object> detail) {
        audit(c, hash, status, message);
        return new Result(status, c.idempotencyKey(), message, detail);
    }

    private void audit(Command c, String hash, String outcome, String message) {
        try {
            own.jdbc().update("insert into agent_command_audit (idempotency_key, command_type, payload_hash, payload, actor_user_id, run_id, dry_run, outcome, message) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    c.idempotencyKey(), c.type(), hash, json(c.payload()), c.actor().userId(), c.actor().runId(), c.dryRun() ? 1 : 0, outcome,
                    message == null ? null : message.substring(0, Math.min(500, message.length())));
        } catch (Exception e) {
            log.warn("写命令审计失败 {}", c.idempotencyKey(), e);
        }
    }

    private Map<String, Object> findCommand(String key) {
        List<Map<String, Object>> r = own.jdbc().queryForList(
                "select status, payload_hash, cast(payload as char) payload, cast(result as char) result, error from agent_command where idempotency_key = ?", key);
        return r.isEmpty() ? null : r.get(0);
    }

    private void update(String key, String status, Map<String, Object> result, String error) {
        own.jdbc().update("update agent_command set status = ?, result = ?, error = ? where idempotency_key = ?", status, result == null ? null : json(result), error, key);
    }

    private static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static JsonNode parse(String s) {
        try {
            return s == null ? JSON.createObjectNode() : JSON.readTree(s);
        } catch (Exception e) {
            return JSON.createObjectNode();
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseMap(String s) {
        try {
            return s == null ? Map.of() : JSON.readValue(s, Map.class);
        } catch (Exception e) {
            return Map.of();
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
