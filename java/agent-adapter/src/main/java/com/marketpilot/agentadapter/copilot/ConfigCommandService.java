package com.marketpilot.agentadapter.copilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.command.CommandService.Command;
import com.marketpilot.agentadapter.command.CommandService.Result;
import com.marketpilot.agentadapter.command.TicketVerifier;
import com.marketpilot.agentadapter.config.ApiException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;

// Copilot 的配置命令（design §Agent① 流程 6–8、§运行中活动的变更分级；plan-phase2.md M11、D1、D3、D4）
// 执行顺序和补发一样：白名单 → 参数 → 幂等表 → 前置检查（只读）→ 验票（试执行跳过）→ 落幂等行 + 票据作废 → 执行 → 回读
//
// 运行中活动的冻结靠命令本身的形状：SUBMIT_STRATEGY_CONFIG 只能新建活动（编号必须没被占用），
// 已有活动只接受补库存、延长结束时间、下线（回滚）三种命令，所以概率表、权重档位、规则树改不了，有票据也不行
// 只管 Copilot 自己建的活动（agent_strategy_config 里登记过的），演示用的种子活动一律不碰
@Service
public class ConfigCommandService {
    private static final Logger log = LoggerFactory.getLogger(ConfigCommandService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    public static final String SUBMIT = "SUBMIT_STRATEGY_CONFIG";
    public static final String ADD_STOCK = "ADD_STOCK";
    public static final String EXTEND_END = "EXTEND_END";
    public static final String ROLLBACK = "ROLLBACK_STRATEGY_CONFIG";
    public static final Set<String> TYPES = Set.of(SUBMIT, ADD_STOCK, EXTEND_END, ROLLBACK);
    // 新建活动时 expectedConfigHash 填这个
    public static final String NEW = "NEW";

    private final ConfigRepository repo;
    private final TicketVerifier tickets;
    private final BaseDb base;
    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).build();

    public ConfigCommandService(ConfigRepository repo, TicketVerifier tickets, BaseDb base) {
        this.repo = repo;
        this.tickets = tickets;
        this.base = base;
    }

    // 执行前的准备：参数解析 + 只读的前置检查。返回 null 表示通过，否则是拒绝原因
    private record Plan(String reject, Map<String, Object> detail, Runnable apply, long activityId) {}

    public Result execute(Command c) {
        Map<String, String> p = c.payload() == null ? Map.of() : c.payload();
        if (c.idempotencyKey() == null || c.idempotencyKey().isBlank()) throw ApiException.invalid("缺少幂等键");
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

        Plan plan = switch (c.type()) {
            case SUBMIT -> planSubmit(p);
            case ADD_STOCK -> planAddStock(p);
            case EXTEND_END -> planExtendEnd(p);
            case ROLLBACK -> planRollback(p);
            default -> throw ApiException.invalid("命令 " + c.type() + " 不在白名单里");
        };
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
            return new Result("ACCEPTED", c.idempotencyKey(), "试执行通过：" + plan.detail().getOrDefault("summary", c.type()), plan.detail());
        }

        final TicketVerifier.Claims tk = claims;
        try {
            repo.ownTx().executeWithoutResult(st -> {
                repo.own().update("insert into agent_ticket_used (ticket_id) values (?)", tk.ticketId());
                repo.own().update("insert into agent_command (idempotency_key, command_type, ticket_id, payload_hash, payload, actor_user_id, run_id, step_id, dry_run, status) "
                            + "values (?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACCEPTED')",
                    c.idempotencyKey(), c.type(), tk.ticketId(), hash, ConfigRepository.json(p), c.actor().userId(), c.actor().runId(), c.actor().stepId());
            });
        } catch (DuplicateKeyException e) {
            Map<String, Object> again = find(c.idempotencyKey());
            if (again != null) return new Result("ALREADY_DONE", c.idempotencyKey(), "重复提交，返回第一次的结果", parseMap(again.get("result")));
            throw ApiException.denied("审批票据已经用过");
        }

        try {
            plan.apply().run();
        } catch (RuntimeException e) {
            log.error("配置命令执行失败 {} {}", c.type(), c.idempotencyKey(), e);
            update(c.idempotencyKey(), "FAILED", null, "执行失败：" + e.getMessage());
            audit(c, hash, "FAILED", e.getMessage());
            return new Result("FAILED", c.idempotencyKey(), "执行失败：" + e.getMessage(), Map.of());
        }

        // 回读：配置哈希、装配后的查找表
        Map<String, Object> detail = new LinkedHashMap<>(plan.detail());
        detail.put("approver", tk.approver());
        Map<String, Object> rows = repo.rowsOf(plan.activityId());
        String newHash = ConfigRows.hash(rows);
        detail.put("configHash", newHash);
        long strategyId = ((Number) ((Map<?, ?>) rows.get("raffleActivity")).get("strategy_id")).longValue();
        Map<String, Object> assembly = SUBMIT.equals(c.type()) ? armory(plan.activityId(), strategyId) : repo.assembly(strategyId);
        detail.put("assembly", assembly);
        if (SUBMIT.equals(c.type())) {
            repo.own().update("insert into agent_strategy_config (activity_id, strategy_id, state, config_hash, table_cells, award_extras, created_by, run_id) values (?, ?, 'ACTIVE', ?, ?, ?, ?, ?)",
                    plan.activityId(), strategyId, newHash, assembly == null ? null : ConfigRepository.json(assembly.get("cells")),
                    p.getOrDefault("extras", "{}"), tk.approver(), c.actor().runId());
        } else {
            repo.own().update("update agent_strategy_config set config_hash = ?, state = ?, drift = null where activity_id = ?",
                    newHash, ROLLBACK.equals(c.type()) ? "CLOSED" : "ACTIVE", plan.activityId());
        }
        change(plan.activityId(), String.valueOf(plan.detail().get("summary")) + "（审批人 " + tk.approver() + "）");
        update(c.idempotencyKey(), "DONE", detail, null);
        audit(c, hash, "DONE", String.valueOf(plan.detail().get("summary")));
        log.info("配置命令完成 type={} key={} activity={} approver={}", c.type(), c.idempotencyKey(), plan.activityId(), tk.approver());
        return new Result("DONE", c.idempotencyKey(), "已生效：" + plan.detail().get("summary"), detail);
    }

    public Result status(String key) {
        Map<String, Object> row = find(key);
        if (row == null) return null;
        return new Result(String.valueOf(row.get("status")), key, row.get("error") != null ? String.valueOf(row.get("error")) : "命令状态", parseMap(row.get("result")));
    }

    // ---------- 新建活动 ----------

    private Plan planSubmit(Map<String, String> p) {
        if (!NEW.equals(p.get("expectedConfigHash"))) return rejected("新建活动的 expectedConfigHash 必须是 NEW；已有活动的策略配置冻结，只能补库存、延期或下线");
        JsonNode rows;
        try {
            rows = JSON.readTree(p.getOrDefault("rows", ""));
        } catch (Exception e) {
            return rejected("rows 不是合法的 JSON");
        }
        if (rows == null || !rows.isObject()) return rejected("缺少 rows");
        List<String> problems = new ArrayList<>(ConfigRows.integrityProblems(rows));
        if (problems.isEmpty()) {
            for (String t : repo.idsTaken(rows)) problems.add(t + " 已存在（编号被占用或想改已有活动）");
            for (Integer id : repo.unknownAwards(rows)) problems.add("奖品 " + id + " 不在底座奖品目录里");
        }
        if (!problems.isEmpty()) return rejected(String.join("；", problems.subList(0, Math.min(5, problems.size()))));
        long activityId = rows.path("raffleActivity").path("activity_id").asLong();
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("summary", "新建活动 " + activityId + "「" + rows.path("raffleActivity").path("activity_name").asText() + "」，策略 " + rows.path("strategy").path("strategy_id").asText());
        d.put("activityId", activityId);
        Map<String, Integer> counts = new LinkedHashMap<>();
        ConfigRows.TABLES.forEach((k, t) -> counts.put(t.name(), t.single() ? 1 : rows.path(k).size()));
        d.put("insertRows", counts);
        return new Plan(null, d, () -> insertAll(rows), activityId);
    }

    private void insertAll(JsonNode rows) {
        repo.writerTx().executeWithoutResult(s -> {
            for (Map.Entry<String, ConfigRows.Table> e : ConfigRows.TABLES.entrySet()) {
                ConfigRows.Table t = e.getValue();
                JsonNode n = rows.path(e.getKey());
                List<JsonNode> list = new ArrayList<>();
                if (t.single()) list.add(n);
                else n.forEach(list::add);
                String sql = "insert into " + t.name() + " (" + String.join(", ", t.columns()) + ") values (" + String.join(", ", java.util.Collections.nCopies(t.columns().size(), "?")) + ")";
                for (JsonNode r : list) {
                    Object[] args = t.columns().stream().map(col -> value(r.path(col))).toArray();
                    repo.writer().update(sql, args);
                }
            }
        });
    }

    private static Object value(JsonNode v) {
        if (v.isMissingNode() || v.isNull()) return null;
        if (v.isIntegralNumber()) return v.asLong();
        if (v.isNumber()) return v.decimalValue();
        return v.asText();
    }

    // 调底座装配接口，再读回查找表
    private Map<String, Object> armory(long activityId, long strategyId) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(repo.baseApiUrl() + "/api/v1/raffle/activity/armory?activityId=" + activityId))
                    .timeout(Duration.ofSeconds(15)).GET().build();
            HttpResponse<String> r = http.send(req, HttpResponse.BodyHandlers.ofString());
            JsonNode body = JSON.readTree(r.body());
            if (!"0000".equals(body.path("code").asText())) log.warn("装配接口返回 {}", r.body());
        } catch (Exception e) {
            log.warn("调用装配接口失败 activity={}", activityId, e);
        }
        return repo.assembly(strategyId);
    }

    // ---------- 已有活动：补库存、延期、下线 ----------

    private Plan checkManaged(Map<String, String> p, Map<String, Object>[] holder) {
        long activityId;
        try {
            activityId = Long.parseLong(p.getOrDefault("activityId", ""));
        } catch (NumberFormatException e) {
            return rejected("activityId 不合法");
        }
        Map<String, Object> m = repo.managed(activityId);
        if (m == null) return rejected("活动 " + activityId + " 不是 Copilot 建的，不能在这里改");
        if (!"ACTIVE".equals(m.get("state"))) return rejected("活动 " + activityId + " 已经下线");
        Map<String, Object> rows = repo.rowsOf(activityId);
        if (rows == null) return rejected("底座里找不到活动 " + activityId);
        String current = ConfigRows.hash(rows);
        if (!current.equals(p.get("expectedConfigHash"))) return rejected("配置已经变了（版本不一致），请重新读取后再提交");
        holder[0] = rows;
        return null;
    }

    @SuppressWarnings("unchecked")
    private Plan planAddStock(Map<String, String> p) {
        Map<String, Object>[] h = new Map[1];
        Plan bad = checkManaged(p, h);
        if (bad != null) return bad;
        long activityId = Long.parseLong(p.get("activityId"));
        int awardId;
        long add;
        try {
            awardId = Integer.parseInt(p.getOrDefault("awardId", ""));
            add = Long.parseLong(p.getOrDefault("add", ""));
        } catch (NumberFormatException e) {
            return rejected("awardId 或 add 不合法");
        }
        if (add <= 0 || add > 1_000_000) return rejected("补库存数量必须在 1 到 1000000 之间");
        long strategyId = ((Number) ((Map<String, Object>) h[0].get("raffleActivity")).get("strategy_id")).longValue();
        boolean has = ((List<Map<String, Object>>) h[0].get("strategyAward")).stream().anyMatch(a -> ((Number) a.get("award_id")).intValue() == awardId);
        if (!has) return rejected("奖品 " + awardId + " 不在这个活动的奖池里");
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("summary", "活动 " + activityId + " 奖品 " + awardId + " 补库存 " + add + " 份");
        return new Plan(null, d, () -> {
            repo.writer().update("update strategy_award set award_count = award_count + ?, award_count_surplus = award_count_surplus + ? where strategy_id = ? and award_id = ?",
                    add, add, strategyId, awardId);
            // Redis 库存：先删掉接下来要用到的位锁，再加剩余（和底座扣减方式一致）
            String key = ConfigRepository.STOCK_KEY + strategyId + "_" + awardId;
            String remaining = repo.redis().opsForValue().get(key);
            if (remaining != null) {
                long r = Long.parseLong(remaining.replace("\"", "").trim());
                List<String> locks = ConfigRows.lockKeysToClear(key, Math.max(0, r), add);
                for (int i = 0; i < locks.size(); i += 2000) repo.redis().delete(locks.subList(i, Math.min(locks.size(), i + 2000)));
                repo.redis().opsForValue().increment(key, add);
            }
        }, activityId);
    }

    @SuppressWarnings("unchecked")
    private Plan planExtendEnd(Map<String, String> p) {
        Map<String, Object>[] h = new Map[1];
        Plan bad = checkManaged(p, h);
        if (bad != null) return bad;
        long activityId = Long.parseLong(p.get("activityId"));
        String newEnd = p.getOrDefault("newEndAt", "");
        if (!newEnd.matches("\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}")) return rejected("newEndAt 格式必须是 yyyy-MM-dd HH:mm:ss（上海时间）");
        String oldEnd = String.valueOf(((Map<String, Object>) h[0].get("raffleActivity")).get("end_date_time"));
        if (newEnd.compareTo(oldEnd) <= 0) return rejected("只能延长结束时间：新的 " + newEnd + " 不晚于现在的 " + oldEnd);
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("summary", "活动 " + activityId + " 结束时间从 " + oldEnd + " 延长到 " + newEnd);
        return new Plan(null, d, () -> {
            repo.writer().update("update raffle_activity set end_date_time = ? where activity_id = ?", LocalDateTime.parse(newEnd, DT), activityId);
            // 底座把活动缓存在 Redis，不清缓存不生效
            repo.redis().delete(ConfigRepository.ACTIVITY_KEY + activityId);
        }, activityId);
    }

    @SuppressWarnings("unchecked")
    private Plan planRollback(Map<String, String> p) {
        Map<String, Object>[] h = new Map[1];
        Plan bad = checkManaged(p, h);
        if (bad != null) return bad;
        long activityId = Long.parseLong(p.get("activityId"));
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("summary", "下线活动 " + activityId + "（状态改为 close，配置行保留）");
        return new Plan(null, d, () -> {
            repo.writer().update("update raffle_activity set state = 'close' where activity_id = ?", activityId);
            repo.redis().delete(ConfigRepository.ACTIVITY_KEY + activityId);
        }, activityId);
    }

    private static Plan rejected(String reason) {
        return new Plan(reason, Map.of(), null, 0);
    }

    // ---------- 幂等表与审计（和补发共用表） ----------

    private Result reject(Command c, String hash, String reason) {
        audit(c, hash, "REJECTED", reason);
        return new Result("REJECTED", c.idempotencyKey(), reason, Map.of());
    }

    private void audit(Command c, String hash, String outcome, String message) {
        try {
            repo.own().update("insert into agent_command_audit (idempotency_key, command_type, payload_hash, payload, actor_user_id, run_id, dry_run, outcome, message) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    c.idempotencyKey(), c.type(), hash, ConfigRepository.json(c.payload()), c.actor().userId(), c.actor().runId(), c.dryRun() ? 1 : 0, outcome,
                    message == null ? null : message.substring(0, Math.min(500, message.length())));
        } catch (Exception e) {
            log.warn("写命令审计失败 {}", c.idempotencyKey(), e);
        }
    }

    private Map<String, Object> find(String key) {
        List<Map<String, Object>> r = repo.own().queryForList(
                "select command_type, status, payload_hash, cast(result as char) result, error from agent_command where idempotency_key = ?", key);
        return r.isEmpty() || !TYPES.contains(String.valueOf(r.get(0).get("command_type"))) ? null : r.get(0);
    }

    private void update(String key, String status, Map<String, Object> result, String error) {
        repo.own().update("update agent_command set status = ?, result = ?, error = ? where idempotency_key = ?",
                status, result == null ? null : ConfigRepository.json(result), error, key);
    }

    private void change(long activityId, String summary) {
        try {
            repo.own().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                    "cfg-" + UUID.randomUUID().toString().substring(0, 12), activityId, LocalDateTime.now(base.zone()), summary.substring(0, Math.min(500, summary.length())));
        } catch (Exception e) {
            log.warn("写配置变更记录失败 activity={}", activityId, e);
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
