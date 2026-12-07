package com.marketpilot.agentadapter.risk;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.command.CommandService.Command;
import com.marketpilot.agentadapter.command.CommandService.Result;
import com.marketpilot.agentadapter.command.TicketVerifier;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.copilot.ConfigRepository;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

// 风险名单的两条命令（plan-phase2.md M16、D5；design §处置的审批方式、§本项目自己的表 activity_risk_action、§风控申诉 3）
//   ADD_TO_RISK_LIST：把一批账号加入本活动风险名单。写处置记录（带依据快照）和 agent_risk_list，
//                     同时把账号写进该策略已有的黑名单规则（底座没有风险名单节点，这是真正让底座只发兜底奖的方式）
//   REMOVE_FROM_RISK_LIST：撤销（补偿命令）。处置记录改 REVOKED（不删行），从黑名单规则里只去掉本命令当初写进去的账号
// 执行顺序和其他命令一样：参数 → 幂等表 → 前置检查（只读）→ 验票（试执行跳过）→ 落幂等行 + 票据作废 → 执行 → 回读
// 写底座配置表用 Copilot 的受限账号（D1：只有配置相关几张表的 INSERT / UPDATE）
@Service
public class RiskActionCommandService {
    private static final Logger log = LoggerFactory.getLogger(RiskActionCommandService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final String ADD = "ADD_TO_RISK_LIST";
    public static final String REMOVE = "REMOVE_FROM_RISK_LIST";
    public static final Set<String> TYPES = Set.of(ADD, REMOVE);
    // 一张卡最多 200 个账号；名单本身受黑名单规则列宽限制，实际更少
    static final int MAX_USERS = 200;
    // agent_risk_list.reason 的前缀：撤销时只删研判处置写的行，不碰 F7 的模拟中台名单
    static final String LIST_REASON_PREFIX = "研判处置 ";
    private static final Pattern USER = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");

    private final BaseDb base;
    private final OwnDb own;
    private final TicketVerifier tickets;
    private final ConfigRepository config;
    private final RiskPlatformRepository platform;

    public RiskActionCommandService(BaseDb base, OwnDb own, TicketVerifier tickets, ConfigRepository config, RiskPlatformRepository platform) {
        this.base = base;
        this.own = own;
        this.tickets = tickets;
        this.config = config;
        this.platform = platform;
    }

    private record Plan(String reject, String summary, Map<String, Object> detail, Runnable apply) {}

    public Result execute(Command c) {
        Map<String, String> p = c.payload() == null ? Map.of() : c.payload();
        if (c.idempotencyKey() == null || c.idempotencyKey().isBlank()) throw ApiException.invalid("缺少幂等键");
        for (String f : List.of("activityId", "userIds", "actionId", "reason")) {
            if (p.get(f) == null || p.get(f).isBlank()) throw ApiException.invalid("payload 缺少 " + f);
        }
        List<String> users = Arrays.stream(p.get("userIds").split(",")).map(String::trim).filter(s -> !s.isEmpty()).distinct().toList();
        if (users.isEmpty() || users.size() > MAX_USERS) throw ApiException.invalid("userIds 要 1～" + MAX_USERS + " 个");
        for (String u : users) if (!USER.matcher(u).matches()) throw ApiException.invalid("账号格式不对：" + u);
        long activityId;
        try {
            activityId = Long.parseLong(p.get("activityId"));
        } catch (NumberFormatException e) {
            throw ApiException.invalid("activityId 不是数字");
        }
        String hash = TicketVerifier.payloadHash(p);

        Map<String, Object> prev = find(c.idempotencyKey());
        if (prev != null) {
            if (!hash.equals(prev.get("payload_hash"))) return reject(c, hash, "幂等键已被另一组参数使用");
            String status = String.valueOf(prev.get("status"));
            Result r = new Result("DONE".equals(status) ? "ALREADY_DONE" : status, c.idempotencyKey(),
                    prev.get("error") != null ? String.valueOf(prev.get("error")) : "重复提交，返回第一次的结果", parseMap(prev.get("result")));
            audit(c, hash, r.status(), r.message());
            return r;
        }

        List<Map<String, Object>> act = base.config().queryForList("select strategy_id from raffle_activity where activity_id = ?", activityId);
        if (act.isEmpty()) return reject(c, hash, "底座里没有活动 " + activityId);
        long strategyId = ((Number) act.get(0).get("strategy_id")).longValue();
        List<String> rule = base.config().queryForList("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, strategyId);
        if (rule.isEmpty()) return reject(c, hash, "策略 " + strategyId + " 没有黑名单规则，风险名单无法生效（D5 的退路需要已有的黑名单规则）");

        Plan plan = ADD.equals(c.type()) ? planAdd(c, p, activityId, strategyId, users, rule.get(0)) : planRemove(c, p, activityId, strategyId, users, rule.get(0));
        if (plan.reject() != null) return reject(c, hash, plan.reject());

        TicketVerifier.Claims claims = null;
        if (!c.dryRun()) {
            try {
                claims = tickets.verify(c.approvalTicket(), c.type(), c.idempotencyKey(), p);
            } catch (ApiException e) {
                audit(c, hash, "REJECTED", e.getMessage());
                throw e;
            }
        }
        if (c.dryRun()) {
            audit(c, hash, "ACCEPTED", "试执行通过");
            return new Result("ACCEPTED", c.idempotencyKey(), "试执行通过：" + plan.summary(), plan.detail());
        }

        final TicketVerifier.Claims tk = claims;
        try {
            own.tx().executeWithoutResult(st -> {
                own.jdbc().update("insert into agent_ticket_used (ticket_id) values (?)", tk.ticketId());
                own.jdbc().update("insert into agent_command (idempotency_key, command_type, ticket_id, payload_hash, payload, actor_user_id, run_id, step_id, dry_run, status) "
                                + "values (?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACCEPTED')",
                        c.idempotencyKey(), c.type(), tk.ticketId(), hash, json(p), c.actor().userId(), c.actor().runId(), c.actor().stepId());
            });
        } catch (DuplicateKeyException e) {
            Map<String, Object> again = find(c.idempotencyKey());
            if (again != null) return new Result("ALREADY_DONE", c.idempotencyKey(), "重复提交，返回第一次的结果", parseMap(again.get("result")));
            throw ApiException.denied("审批票据已经用过");
        }

        Map<String, Object> detail = new LinkedHashMap<>(plan.detail());
        try {
            current.set(new Ctx(tk, c.idempotencyKey(), p.get("runId")));
            plan.apply().run();
        } catch (RuntimeException e) {
            log.error("风险名单命令执行失败 {} {}", c.type(), c.idempotencyKey(), e);
            update(c.idempotencyKey(), "FAILED", null, "执行失败：" + e.getMessage());
            audit(c, hash, "FAILED", e.getMessage());
            return new Result("FAILED", c.idempotencyKey(), "执行失败：" + e.getMessage(), Map.of());
        } finally {
            current.remove();
        }
        // 回读：黑名单规则里应该有（或没有）这批账号
        String now = base.config().queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, strategyId);
        Set<String> members = new HashSet<>(BlacklistRule.parse(now).members());
        @SuppressWarnings("unchecked")
        List<String> touched = (List<String>) plan.detail().getOrDefault("touched", List.of());
        boolean ok = ADD.equals(c.type()) ? members.containsAll(touched) : touched.stream().noneMatch(members::contains);
        detail.put("blacklistLength", now.length());
        detail.put("verified", ok);
        detail.put("approver", tk.approver());
        if (!ok) {
            update(c.idempotencyKey(), "FAILED", detail, "回读核对失败：黑名单规则和预期不一致");
            audit(c, hash, "FAILED", "回读核对失败");
            return new Result("FAILED", c.idempotencyKey(), "回读核对失败：黑名单规则和预期不一致", detail);
        }
        update(c.idempotencyKey(), "DONE", detail, null);
        audit(c, hash, "DONE", plan.summary());
        log.info("风险名单命令完成 {} key={} approver={} {}", c.type(), c.idempotencyKey(), tk.approver(), plan.summary());
        return new Result("DONE", c.idempotencyKey(), plan.summary() + "；回读核对：黑名单规则已生效", detail);
    }

    // 执行阶段需要的票据信息（apply 是 Runnable，用线程变量传）
    private record Ctx(TicketVerifier.Claims ticket, String key, String runId) {}

    private final ThreadLocal<Ctx> current = new ThreadLocal<>();

    private Plan planAdd(Command c, Map<String, String> p, long activityId, long strategyId, List<String> users, String ruleValue) {
        Set<String> active = activeUsers(activityId);
        List<String> fresh = users.stream().filter(u -> !active.contains(u)).toList();
        if (fresh.isEmpty()) return new Plan("这批账号都已经在本活动风险名单里", null, null, null);
        BlacklistRule.Parsed merged = BlacklistRule.merge(ruleValue, fresh, Set.of());
        if (!BlacklistRule.fits(merged)) {
            return new Plan("黑名单规则容量不足：写入后 " + merged.render().length() + " 个字符，超过底座列宽 " + BlacklistRule.MAX_LENGTH
                    + "（D5 的代价：只适合演示规模的名单）。请剔除部分账号或先撤销旧的处置", null, null, null);
        }
        Map<String, String> reasons = parseStringMap(p.get("memberReasons"));
        Map<String, Object> detail = new LinkedHashMap<>();
        detail.put("touched", fresh);
        detail.put("alreadyListed", users.stream().filter(active::contains).toList());
        detail.put("strategyId", strategyId);
        String summary = "活动 " + activityId + " 风险名单新增 " + fresh.size() + " 个账号，并写进策略 " + strategyId + " 的黑名单规则（命中后只发兜底奖）";
        detail.put("summary", summary);
        return new Plan(null, summary, detail, () -> {
            Ctx ctx = current.get();
            LocalDateTime now = LocalDateTime.now(base.zone());
            own.tx().executeWithoutResult(st -> {
                for (String u : fresh) {
                    Map<String, Object> snap = platform.profile("ACCOUNT", u, "MARKETING");
                    own.jdbc().update("insert into activity_risk_action (action_id, activity_id, user_id, action_type, snapshot, member_reason, expire_at, idempotency_key, ticket_id, approver, status, run_id, created_at) "
                                    + "values (?, ?, ?, 'ADD_TO_RISK_LIST', ?, ?, null, ?, ?, ?, 'ACTIVE', ?, ?)",
                            p.get("actionId"), activityId, u, json(snap == null ? Map.of("profile", "NONE") : snap), cut(reasons.getOrDefault(u, p.get("reason")), 256),
                            ctx.key(), ctx.ticket().ticketId(), cut(ctx.ticket().approver(), 128), ctx.runId(), now);
                    own.jdbc().update("insert ignore into agent_risk_list (activity_id, user_id, risk_level, listed_time, reason) values (?, ?, ?, ?, ?)",
                            activityId, u, snap == null ? "UNKNOWN" : String.valueOf(snap.get("riskLevel")), now, cut(LIST_REASON_PREFIX + p.get("actionId"), 256));
                }
            });
            rewriteBlacklist(strategyId, fresh, Set.of());
            own.jdbc().update("update activity_risk_action set blacklist_written = 1 where action_id = ? and user_id in (" + placeholders(fresh.size()) + ")",
                    concat(p.get("actionId"), fresh));
            changeLog(activityId, now, "策略 " + strategyId + " 黑名单新增 " + fresh.size() + " 个账号（研判处置 " + p.get("actionId") + "，审批人 " + ctx.ticket().approver() + "）");
        });
    }

    private Plan planRemove(Command c, Map<String, String> p, long activityId, long strategyId, List<String> users, String ruleValue) {
        String actionId = p.get("actionId");
        List<Map<String, Object>> rows = own.jdbc().queryForList(
                "select user_id, blacklist_written from activity_risk_action where activity_id = ? and status = 'ACTIVE' and user_id in (" + placeholders(users.size()) + ")"
                        + ("*".equals(actionId) ? "" : " and action_id = ?"),
                concat(activityId, users, "*".equals(actionId) ? null : actionId));
        if (rows.isEmpty()) return new Plan("这批账号没有可撤销的处置（不在研判处置的风险名单里，或已经撤销）", null, null, null);
        List<String> targets = rows.stream().map(r -> String.valueOf(r.get("user_id"))).distinct().toList();
        Map<String, Object> detail = new LinkedHashMap<>();
        detail.put("touched", targets);
        detail.put("notListed", users.stream().filter(u -> !targets.contains(u)).toList());
        detail.put("strategyId", strategyId);
        String summary = "活动 " + activityId + " 风险名单撤销 " + targets.size() + " 个账号，并从策略 " + strategyId + " 的黑名单规则里移除";
        detail.put("summary", summary);
        return new Plan(null, summary, detail, () -> {
            LocalDateTime now = LocalDateTime.now(base.zone());
            own.tx().executeWithoutResult(st -> {
                own.jdbc().update("update activity_risk_action set status = 'REVOKED', revoked_at = ?, revoke_source = ? where activity_id = ? and status = 'ACTIVE' and user_id in ("
                        + placeholders(targets.size()) + ")" + ("*".equals(actionId) ? "" : " and action_id = ?"), concat(now, cut(p.get("reason"), 128), activityId, targets, "*".equals(actionId) ? null : actionId));
                // 还有别的 ACTIVE 处置的账号保留在名单里
                Set<String> still = activeUsers(activityId);
                List<String> gone = targets.stream().filter(u -> !still.contains(u)).toList();
                if (!gone.isEmpty()) {
                    own.jdbc().update("delete from agent_risk_list where activity_id = ? and reason like ? and user_id in (" + placeholders(gone.size()) + ")",
                            concat(activityId, LIST_REASON_PREFIX + "%", gone));
                }
            });
            Set<String> still = activeUsers(activityId);
            rewriteBlacklist(strategyId, List.of(), new HashSet<>(targets.stream().filter(u -> !still.contains(u)).toList()));
            changeLog(activityId, now, "策略 " + strategyId + " 黑名单移除 " + targets.size() + " 个账号（撤销研判处置，来源：" + p.get("reason") + "）");
        });
    }

    // 条件更新：读到的值没被别人改过才写，冲突就重读重算，最多 3 次
    private void rewriteBlacklist(long strategyId, List<String> add, Set<String> remove) {
        JdbcTemplate w = config.writer();
        for (int i = 0; i < 3; i++) {
            String cur = w.queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, strategyId);
            BlacklistRule.Parsed next = BlacklistRule.merge(cur, add, remove);
            if (!BlacklistRule.fits(next)) throw new IllegalStateException("黑名单规则容量不足：" + next.render().length() + " 个字符");
            if (next.render().equals(cur)) return;
            int n = w.update("update strategy_rule set rule_value = ? where strategy_id = ? and rule_model = 'rule_blacklist' and rule_value = ?", next.render(), strategyId, cur);
            if (n == 1) return;
        }
        throw new IllegalStateException("黑名单规则被并发修改，重试 3 次仍冲突");
    }

    // 本活动风险名单里研判处置、仍然 ACTIVE 的账号
    public Set<String> activeUsers(long activityId) {
        return new HashSet<>(own.jdbc().queryForList("select distinct user_id from activity_risk_action where activity_id = ? and status = 'ACTIVE'", String.class, activityId));
    }

    public List<Map<String, Object>> records(long activityId, boolean activeOnly) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> r : own.jdbc().queryForList(
                "select action_id, activity_id, user_id, status, run_id, cast(snapshot as char) snapshot, member_reason, created_at, revoked_at, revoke_source from activity_risk_action where activity_id = ?"
                        + (activeOnly ? " and status = 'ACTIVE'" : "") + " order by id desc limit 1000", activityId)) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("actionId", r.get("action_id"));
            m.put("activityId", String.valueOf(r.get("activity_id")));
            m.put("userId", r.get("user_id"));
            m.put("status", r.get("status"));
            m.put("runId", r.get("run_id"));
            Map<String, Object> snap = new LinkedHashMap<>(parseMap(r.get("snapshot")));
            snap.put("memberReason", r.get("member_reason"));
            m.put("snapshot", snap);
            m.put("createdAt", base.iso((LocalDateTime) r.get("created_at")));
            m.put("revokedAt", r.get("revoked_at") == null ? null : base.iso((LocalDateTime) r.get("revoked_at")));
            m.put("revokeSource", r.get("revoke_source"));
            out.add(m);
        }
        return out;
    }

    public Result status(String key) {
        Map<String, Object> row = find(key);
        if (row == null || !TYPES.contains(String.valueOf(row.get("command_type")))) return null;
        return new Result(String.valueOf(row.get("status")), key, row.get("error") != null ? String.valueOf(row.get("error")) : "命令状态", parseMap(row.get("result")));
    }

    private void changeLog(long activityId, LocalDateTime at, String summary) {
        own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                "chg-" + UUID.randomUUID().toString().substring(0, 8), activityId, at, cut(summary, 512));
    }

    private Result reject(Command c, String hash, String reason) {
        audit(c, hash, "REJECTED", reason);
        return new Result("REJECTED", c.idempotencyKey(), reason, Map.of());
    }

    private void audit(Command c, String hash, String outcome, String message) {
        try {
            own.jdbc().update("insert into agent_command_audit (idempotency_key, command_type, payload_hash, payload, actor_user_id, run_id, dry_run, outcome, message) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    c.idempotencyKey(), c.type(), hash, json(c.payload()), c.actor().userId(), c.actor().runId(), c.dryRun() ? 1 : 0, outcome, cut(message, 500));
        } catch (Exception e) {
            log.warn("写命令审计失败 {}", c.idempotencyKey(), e);
        }
    }

    private Map<String, Object> find(String key) {
        List<Map<String, Object>> r = own.jdbc().queryForList(
                "select command_type, status, payload_hash, cast(result as char) result, error from agent_command where idempotency_key = ?", key);
        return r.isEmpty() ? null : r.get(0);
    }

    private void update(String key, String status, Map<String, Object> result, String error) {
        own.jdbc().update("update agent_command set status = ?, result = ?, error = ? where idempotency_key = ?", status, result == null ? null : json(result), error, key);
    }

    private static String placeholders(int n) {
        return String.join(",", java.util.Collections.nCopies(n, "?"));
    }

    // 拼 SQL 参数：列表展开，null 跳过
    private static Object[] concat(Object... parts) {
        List<Object> out = new ArrayList<>();
        for (Object o : parts) {
            if (o == null) continue;
            if (o instanceof List<?> l) out.addAll(l);
            else out.add(o);
        }
        return out.toArray();
    }

    private static String cut(String s, int n) {
        return s == null ? null : s.substring(0, Math.min(n, s.length()));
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

    private static Map<String, String> parseStringMap(String s) {
        Map<String, String> out = new LinkedHashMap<>();
        if (s == null || s.isBlank()) return out;
        try {
            JsonNode n = JSON.readTree(s);
            n.fields().forEachRemaining(e -> out.put(e.getKey(), e.getValue().asText()));
        } catch (Exception e) {
            throw ApiException.invalid("memberReasons 不是合法 JSON");
        }
        return out;
    }
}
