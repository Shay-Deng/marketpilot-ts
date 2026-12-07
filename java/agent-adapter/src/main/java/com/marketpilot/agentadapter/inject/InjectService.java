package com.marketpilot.agentadapter.inject;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.decision.DecisionLogIndexer;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

// 真实底座上的故障注入器（只在测试环境打开 agent.inject.enabled）。
// 原则：抽奖走底座自己的 HTTP 接口，故障用真实手段制造（下游服务不可用、改黑名单配置），只有"让故障看起来已经持续了一段时间"
// 这一步会把注入用户的几行记录时间往前平移，否则要真等 5 分钟才过 S7 的时限。
//   F1 发奖消息丢失：给 send_award 队列临时下发 max-length=0 + reject-publish 策略 → 用户抽奖 → 底座投递被拒收，
//      但它不开发布确认，任务表照样标成已发送，中奖记录停在 create → 撤销策略。消息丢失是底座真实存在的缺陷，不是造假数据。
//   F2 Redis 库存被手工改小：把随机积分奖品的 Redis 库存直接 SET 成 0（数据库仍有剩余）→ 用户抽奖，抽中它时库存扣减失败、走兜底
//   F4 规则树接错：给主规则树加一条"库存扣减成功 → 兜底"的连线并清掉底座的规则树缓存 → 用户抽奖，扣了库存却发兜底奖品
//   F3 次数锁未解锁：一批新用户各抽一次，挑一个抽中"抽满 N 次才解锁"的奖品、被次数锁拦下走兜底的用户（底座正常行为，不改任何东西）
//   F5 活动未装配就开放：删掉策略下所有奖品的 Redis 库存 key（模拟 Redis 迁移后没重新装配），记一条"活动重新开放"运维事件 → 抽奖，库存扣减全部失败、走兜底
//   F6 黑名单接管：把目标用户加进策略的黑名单规则 → 抽奖
//   F7 风控中台（模拟）：风控中台是外部系统，底座没有对接。这里用适配层自己的 agent_risk_list 表充当风控中台的名单，
//      "随机封一个账号"（列入高风险名单）→ 用户抽奖；适配层把名单生效之后的抽奖按"风险名单接管、发兜底奖品"上报
// F2 / F4 / F5 改的是底座的共享状态，改之前先记撤销记录（agent_inject_undo），下一次注入或 reset 时恢复原样。
// F2 / F3 / F4 / F5 需要底座日志索引（BASE_LOG_PATH）：底座不落决策表，候选奖品、规则树走了哪些节点只在日志里
@Service
public class InjectService {
    private static final Logger log = LoggerFactory.getLogger(InjectService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final long ACTIVITY_ID = 100301L;
    // 给测试用户充抽奖次数的 sku（活动 100301）
    private static final String RECHARGE_SKU = "9011";
    private static final String REJECT_POLICY = "marketpilot-f1-reject";
    // 发放后会回写到账状态的奖品类型（底座 UserCreditRandomAward：条件更新 award_state create → completed）
    private static final String CREDIT_AWARD_KEY = "user_credit_random";
    // 底座 Constants.RedisKey.STRATEGY_AWARD_COUNT_KEY / STRATEGY_AWARD_COUNT_QUERY_KEY
    private static final String STOCK_KEY = "strategy_award_count_key_";
    private static final String STOCK_QUEUE_KEY = "strategy_award_count_query_key";
    // 底座 Constants.RedisKey.RULE_TREE_VO_KEY
    private static final String TREE_CACHE_KEY = "rule_tree_vo_key_";
    private static final List<String> ORIGINAL_BLACKLIST = List.of("user001", "user002", "user003");
    // 风控中台（模拟）列入名单时给的原因
    private static final String RISK_REASON = "与已知团伙共用设备 3 台";

    private final AdapterProperties props;
    private final BaseDb base;
    private final OwnDb own;
    private final RabbitTemplate rabbit;
    private final StringRedisTemplate redis;
    private final DecisionLogIndexer indexer;
    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).build();
    private JdbcTemplate[] writers;

    public InjectService(AdapterProperties props, BaseDb base, OwnDb own, RabbitTemplate rabbit, StringRedisTemplate redis, DecisionLogIndexer indexer) {
        this.props = props;
        this.base = base;
        this.own = own;
        this.rabbit = rabbit;
        this.redis = redis;
        this.indexer = indexer;
    }

    public record Injected(String scenario, String targetUserId, String activityId, String ticketText, Map<String, Object> expected, String reportedAt, Map<String, Object> notes) {}

    public synchronized Injected inject(String scenario, long seed) {
        if (!props.inject().enabled()) throw ApiException.denied("故障注入器没有打开（AGENT_INJECT_ENABLED=true 只用于测试环境）");
        if (!List.of("F1", "F2", "F3", "F4", "F5", "F6", "F7").contains(scenario)) {
            throw ApiException.invalid("真实底座支持注入 F1～F7");
        }
        if (List.of("F2", "F3", "F4", "F5").contains(scenario) && !indexer.enabled()) {
            throw ApiException.invalid("F2 / F3 / F4 / F5 需要底座日志索引：把 BASE_LOG_PATH 指向底座的 log_info.log");
        }
        // 上一次注入改过的底座状态先恢复，再把演练抽掉的奖品库存补满
        undo();
        List<String> refilled = refillStock(strategyId());
        Random rnd = new Random(seed);
        String tag = Long.toString(Math.abs(rnd.nextLong()) % 1_000_000L + 1_000_000L, 36);
        String target = "mp_" + tag;
        List<String> background = new ArrayList<>();
        for (int i = 1; i <= 6; i++) background.add("mp_" + tag + "_bg" + i);

        call("GET", "/api/v1/raffle/activity/armory?activityId=" + ACTIVITY_ID, null);
        List<String> all = new ArrayList<>(background);
        all.add(target);
        for (String u : all) recharge(u);
        for (String u : all) waitAccount(u);

        Map<String, Object> notes = new LinkedHashMap<>();
        if (!refilled.isEmpty()) notes.put("refilledAwards", refilled);
        return switch (scenario) {
            case "F1" -> f1(target, background, notes);
            case "F2" -> f2(target, background, notes);
            case "F3" -> f3(target, background, notes);
            case "F4" -> f4(target, background, notes);
            case "F5" -> f5(target, background, notes);
            case "F6" -> f6(target, background, notes);
            default -> f7(target, background, notes);
        };
    }

    // ---------- 给 R1–R5 行为剧本用（risk.RiskScenarioService）：和 F1–F7 共用一把锁、共用充值和抽奖 ----------

    // 在注入器的锁里跑：先恢复上一次注入改过的底座状态、补满库存、装配一次
    public synchronized <T> T exclusive(java.util.function.Supplier<T> body) {
        if (!props.inject().enabled()) throw ApiException.denied("故障注入器没有打开（AGENT_INJECT_ENABLED=true 只用于测试环境）");
        undo();
        refillStock(strategyId());
        call("GET", "/api/v1/raffle/activity/armory?activityId=" + ACTIVITY_ID, null);
        return body.get();
    }

    // 给一批测试用户充抽奖次数并等到账
    public void prepareUsers(List<String> users) {
        for (String u : users) recharge(u);
        for (String u : users) waitAccount(u);
    }

    public JsonNode drawAs(String userId) {
        return draw(userId);
    }

    // 验证名单处置是否生效（plan-phase2.md M16 验收，只在测试环境）：给这个用户充一次次数、真实抽一次，
    // 返回抽到的奖品和策略黑名单规则当前的兜底奖品、是否在名单里
    public Map<String, Object> probeDraw(String userId) {
        if (!props.inject().enabled()) throw ApiException.denied("故障注入器没有打开（AGENT_INJECT_ENABLED=true 只用于测试环境）");
        if (userId == null || !userId.matches("^[A-Za-z0-9_]{3,32}$")) throw ApiException.invalid("用户 ID 只能是 3-32 位字母、数字、下划线");
        prepareUsers(List.of(userId));
        JsonNode d = draw(userId);
        String rule = writer(0).queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, strategyId());
        String[] parts = rule == null ? new String[] {""} : rule.split(":", 2);
        List<String> members = parts.length > 1 ? List.of(parts[1].split(",")) : List.of();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("userId", userId);
        out.put("activityId", String.valueOf(ACTIVITY_ID));
        out.put("awardId", d.path("awardId").asInt());
        out.put("awardTitle", awardTitle(userId));
        out.put("blacklistAward", parts[0]);
        out.put("listed", members.contains(userId));
        return out;
    }

    public String weightRule() {
        return base.config().queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_weight'", String.class, strategyId());
    }

    // 改权重档位配置（R4 配置漏洞）：记撤销记录、配置变更、运维事件，再重新装配让新档位的查找表生效
    public String setWeightRule(String value) {
        long sid = strategyId();
        String original = weightRule();
        undoRecord("RULE_WEIGHT", String.valueOf(sid), original);
        writer(0).update("update strategy_rule set rule_value = ? where strategy_id = ? and rule_model = 'rule_weight'", value, sid);
        LocalDateTime at = LocalDateTime.now(base.zone());
        String summary = "策略 " + sid + " 权重档位 " + original + " → " + value;
        own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, at, summary + "（规则配置发布）");
        ops("ev-" + UUID.randomUUID().toString().substring(0, 8), at, "CONFIG_CHANGE", "strategy_rule:" + sid + ":rule_weight", "发布策略规则配置：" + summary);
        call("GET", "/api/v1/raffle/activity/armory?activityId=" + ACTIVITY_ID, null);
        return summary;
    }

    // 恢复注入改过的底座状态；返回恢复了几处
    public synchronized int reset() {
        if (!props.inject().enabled()) throw ApiException.denied("故障注入器没有打开（AGENT_INJECT_ENABLED=true 只用于测试环境）");
        int n = undo();
        refillStock(strategyId());
        return n;
    }

    // ---------- 补库存：演练的背景用户是真实抽奖，会把小奖品的库存抽光，访客就只能抽到兜底的随机积分 ----------
    // 每次注入前（和还原时）把库存低于配置数量的奖品补满。只在测试环境（注入器打开）执行，不改底座代码和表结构。
    // 要和底座的扣库存机制保持一致，四样一起处理：
    //   1. 清掉这个奖品的库存回写队列（底座的 xxl-job 消费它给数据库减 1；没消费完的会在补满后把数据库扣得比 Redis 少）
    //   2. 删掉库存位锁 key_{剩余}：底座扣库存后用剩余值 SETNX 一个锁，锁还在的剩余值不会再卖出去
    //   3. 数据库剩余改回配置数量
    //   4. 最后才把 Redis 剩余设回配置数量（先设的话，中间有人抽奖会撞上还没删的锁）
    // 不记运维事件：补满后 Redis、数据库、位锁三者一致，不构成任何断点；记了反而会被关联成 F2 / F5 的"变更"
    private List<String> refillStock(long sid) {
        List<String> refilled = new ArrayList<>();
        for (Map<String, Object> a : writer(0).queryForList(
                "select award_id, award_count, award_count_surplus from strategy_award where strategy_id = ?", sid)) {
            int awardId = ((Number) a.get("award_id")).intValue();
            int count = ((Number) a.get("award_count")).intValue();
            int db = ((Number) a.get("award_count_surplus")).intValue();
            String key = STOCK_KEY + sid + "_" + awardId;
            String rv = redis.opsForValue().get(key);
            // Redis 里没有 key：活动没装配，不是补库存能解决的，留给装配
            if (rv == null) continue;
            int remaining = Integer.parseInt(rv);
            if (!needsRefill(remaining, db, count)) continue;
            redis.delete(STOCK_QUEUE_KEY + "_" + sid + "_" + awardId);
            for (List<String> chunk : lockKeyChunks(key, count, 2000)) redis.delete(chunk);
            writer(0).update("update strategy_award set award_count_surplus = award_count where strategy_id = ? and award_id = ?", sid, awardId);
            redis.opsForValue().set(key, String.valueOf(count));
            refilled.add(awardId + ":" + remaining + "→" + count);
        }
        if (!refilled.isEmpty()) log.warn("演练前补满奖品库存 {}", refilled);
        return refilled;
    }

    // 库存低于配置数量，或者数据库和 Redis 对不上（回写队列积压）就补
    static boolean needsRefill(int redisRemaining, int dbRemaining, int count) {
        return redisRemaining < count || dbRemaining < count;
    }

    // 位锁 key_{0..count-1}，按批次分好，一次 DEL 不要太大
    static List<List<String>> lockKeyChunks(String key, int count, int size) {
        List<List<String>> out = new ArrayList<>();
        for (int from = 0; from < count; from += size) {
            List<String> chunk = new ArrayList<>();
            for (int n = from; n < Math.min(count, from + size); n++) chunk.add(key + "_" + n);
            out.add(chunk);
        }
        return out;
    }

    private int undo() {
        List<Map<String, Object>> rows = own.jdbc().queryForList("select id, kind, target, original from agent_inject_undo order by id desc");
        for (Map<String, Object> r : rows) {
            String target = (String) r.get("target");
            String original = (String) r.get("original");
            switch ((String) r.get("kind")) {
                // 库存要恢复成改之前的准确值：底座扣库存时会用扣减后的值 SETNX 一个位锁，随手改个更大的值会撞上已有的锁
                case "REDIS_VALUE" -> {
                    redis.opsForValue().set(target, original);
                    // 恢复也是一次手工改库存，照实记进运维事件
                    ops("ev-" + UUID.randomUUID().toString().substring(0, 8), LocalDateTime.now(base.zone()), "REDIS_STOCK_MANUAL_EDIT", "redis:" + target,
                            "恢复：把 " + target + " 改回 " + original);
                }
                // F5 的恢复：相当于重新装配，把库存 key 原样放回去（不记"装配"运维事件，免得下一次 F5 的"开放前没有装配"关联不上）
                case "REDIS_RESTORE" -> redis.opsForValue().set(target, original);
                case "TREE_LINE" -> {
                    String[] l = original.split("\\|");
                    writer(0).update("delete from rule_tree_node_line where tree_id = ? and rule_node_from = ? and rule_limit_value = ? and rule_node_to = ?", target, l[0], l[1], l[2]);
                    redis.delete(TREE_CACHE_KEY + target);
                    String summary = "恢复：删除规则树 " + target + " 的连线 " + l[0] + " -[" + l[1] + "]-> " + l[2];
                    own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                            "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, LocalDateTime.now(base.zone()), summary);
                    ops("ev-" + UUID.randomUUID().toString().substring(0, 8), LocalDateTime.now(base.zone()), "CONFIG_CHANGE", "rule_tree:" + target, "发布规则树配置：" + summary);
                }
                // R4 的恢复：权重档位改回原值并重新装配
                case "RULE_WEIGHT" -> {
                    writer(0).update("update strategy_rule set rule_value = ? where strategy_id = ? and rule_model = 'rule_weight'", original, Long.parseLong(target));
                    String summary = "恢复：策略 " + target + " 权重档位改回 " + original;
                    own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                            "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, LocalDateTime.now(base.zone()), summary);
                    ops("ev-" + UUID.randomUUID().toString().substring(0, 8), LocalDateTime.now(base.zone()), "CONFIG_CHANGE", "strategy_rule:" + target + ":rule_weight", "发布策略规则配置：" + summary);
                    call("GET", "/api/v1/raffle/activity/armory?activityId=" + ACTIVITY_ID, null);
                }
                default -> log.warn("未知的撤销记录 {}", r);
            }
            own.jdbc().update("delete from agent_inject_undo where id = ?", r.get("id"));
            log.warn("已恢复注入改动 {} {}", r.get("kind"), target);
        }
        return rows.size();
    }

    private void undoRecord(String kind, String target, String original) {
        own.jdbc().update("insert into agent_inject_undo (kind, target, original) values (?, ?, ?)", kind, target, original);
    }

    private Injected f2(String target, List<String> background, Map<String, Object> notes) {
        long sid = strategyId();
        int awardId = creditAwardId(sid);
        String key = "strategy_award_count_key_" + sid + "_" + awardId;
        String original = redis.opsForValue().get(key);
        if (original == null) throw new IllegalStateException("奖品 " + awardId + " 在 Redis 里没有库存 key（活动没装配？）");
        Integer dbSurplus = base.config().queryForObject("select award_count_surplus from strategy_award where strategy_id = ? and award_id = ?", Integer.class, sid, awardId);
        String title = base.config().queryForObject("select award_title from strategy_award where strategy_id = ? and award_id = ?", String.class, sid, awardId);
        // 先记撤销记录再改
        undoRecord("REDIS_VALUE", key, original);
        LocalDateTime at = LocalDateTime.now(base.zone());
        redis.opsForValue().set(key, "0");
        ops("ev-" + UUID.randomUUID().toString().substring(0, 8), at, "REDIS_STOCK_MANUAL_EDIT", "redis:" + key,
                "手工把奖品 " + awardId + "（" + title + "）的 Redis 库存从 " + original + " 改成 0，数据库剩余 " + dbSurplus);
        sleep(200);

        // 目标用户连抽 3 次，其他用户各抽 2 次；抽中这个奖品的都会库存扣减失败、走兜底
        for (int i = 0; i < 3; i++) draw(target);
        for (String u : background) {
            draw(u);
            draw(u);
        }
        // 投诉人：第一个"抽中这个奖品、库存扣减失败"，且没有走到底座种子缺陷路径的用户。
        // 种子数据里 tree_lock_3 解锁后直连兜底（抽满 3 次后才会走到），那是更靠前的 S4 断点，会盖住这次注入的 S5
        List<String> users = new ArrayList<>();
        users.add(target);
        users.addAll(background);
        String chosen = null;
        List<Map<String, Object>> ds = List.of();
        for (String u : users) {
            ds = awaitDecisions(u, u.equals(target) ? 3 : 2);
            if (ds.stream().anyMatch(d -> stockFailed(d, awardId)) && ds.stream().noneMatch(InjectService::lockPassToFallback)) {
                chosen = u;
                break;
            }
        }
        if (chosen == null) throw new IllegalStateException("没有用户在抽中奖品 " + awardId + " 时库存扣减失败，换个 seed 重试");
        ds = awaitDecisions(chosen, 1);
        target = chosen;
        notes.put("redisKey", key);
        notes.put("redisBefore", original);
        notes.put("dbSurplus", dbSurplus);
        notes.put("targetDecisions", ds.stream().map(d -> d.get("candidate_award_id") + "→" + d.get("award_id") + " [" + d.get("tree_path") + "]").toList());
        return new Injected("F2", target, String.valueOf(ACTIVITY_ID),
                "用户 " + target + " 反馈：刚才在活动 " + ACTIVITY_ID + " 连抽了几次，拿到的都是保底的随机积分，感觉不对劲，请帮忙查一下。",
                Map.of("verdict", "ROOT_CAUSE_FOUND", "stage", "S5", "code", "STOCK_MISMATCH", "keyEvidence", List.of("BREAK", "STAGE_STATS", "CHANGE")),
                Instant.now().toString(), notes);
    }

    private Injected f4(String target, List<String> background, Map<String, Object> notes) {
        long sid = strategyId();
        int creditAward = creditAwardId(sid);
        // 主规则树：随机积分（中奖概率最高）用的那棵
        String tree = base.config().queryForObject("select rule_models from strategy_award where strategy_id = ? and award_id = ?", String.class, sid, creditAward);
        Integer exists = writer(0).queryForObject(
                "select count(*) from rule_tree_node_line where tree_id = ? and rule_node_from = 'rule_stock' and rule_limit_value = 'TAKE_OVER'", Integer.class, tree);
        if (exists != null && exists > 0) throw new IllegalStateException("规则树 " + tree + " 的库存节点已经有 TAKE_OVER 连线，先恢复再注入");
        undoRecord("TREE_LINE", tree, "rule_stock|TAKE_OVER|rule_luck_award");
        LocalDateTime at = LocalDateTime.now(base.zone());
        writer(0).update("insert into rule_tree_node_line (tree_id, rule_node_from, rule_node_to, rule_limit_type, rule_limit_value) values (?, 'rule_stock', 'rule_luck_award', 'EQUAL', 'TAKE_OVER')", tree);
        // 底座把规则树缓存在 Redis，不清缓存改动不生效
        redis.delete(TREE_CACHE_KEY + tree);
        String summary = "规则树 " + tree + " 新增连线 rule_stock -[TAKE_OVER]-> rule_luck_award";
        own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, at, summary + "（规则配置发布）");
        ops("ev-" + UUID.randomUUID().toString().substring(0, 8), at, "CONFIG_CHANGE", "rule_tree:" + tree, "发布规则树配置：" + summary);
        sleep(200);

        List<String> users = new ArrayList<>();
        users.add(target);
        users.addAll(background);
        for (int i = 0; i < 3; i++) draw(target);
        for (String u : background) draw(u);
        // 目标用户：优先选一个抽中了非随机积分奖品、却因为接错的连线拿到兜底的用户，现象最直观
        String chosen = null;
        String fallbackChoice = null;
        for (String u : users) {
            List<Map<String, Object>> uds = awaitDecisions(u, u.equals(target) ? 3 : 1);
            // 走到过底座种子缺陷路径的用户不选，免得两个 S4 缺陷混在一起
            if (uds.stream().anyMatch(InjectService::lockPassToFallback)) continue;
            for (Map<String, Object> d : uds) {
                if (!miswired(d)) continue;
                if (fallbackChoice == null) fallbackChoice = u;
                if (chosen == null && ((Number) d.get("candidate_award_id")).intValue() != creditAward) chosen = u;
            }
        }
        if (chosen == null) chosen = fallbackChoice;
        if (chosen == null) throw new IllegalStateException("没有用户走到接错的连线，换个 seed 重试");
        notes.put("tree", tree);
        notes.put("change", summary);
        notes.put("targetDecisions", awaitDecisions(chosen, 1).stream().map(d -> d.get("candidate_award_id") + "→" + d.get("award_id") + " [" + d.get("tree_path") + "]").toList());
        return new Injected("F4", chosen, String.valueOf(ACTIVITY_ID),
                "用户 " + chosen + " 反馈：刚才在活动 " + ACTIVITY_ID + " 抽奖，页面提示中奖了，结果到手的只是保底的随机积分，请帮忙查一下。",
                Map.of("verdict", "ROOT_CAUSE_FOUND", "stage", "S4", "code", "TREE_MISWIRED", "keyEvidence", List.of("BREAK", "CONFIG_DEFECT", "CHANGE")),
                Instant.now().toString(), notes);
    }

    private Injected f3(String target, List<String> background, Map<String, Object> notes) {
        // 新用户今天的抽奖次数少，抽中带次数锁的奖品时会被拦下、走兜底：抽满 2 次 / 3 次才解锁的两个奖品各 3%，
        // 第 1 次抽中哪个都会被拦，第 2 次抽中"抽满 3 次"那个也会被拦。每人只抽 2 次（第 3 次会碰上底座种子缺陷 tree_lock_3 的路径）。
        // 候选奖品按概率抽，一批人不一定有人中，就再加一批新用户，最多 200 人
        List<String> users = new ArrayList<>();
        users.add(target);
        users.addAll(background);
        String luck = luckAwardId(strategyId());
        String chosen = firstQuotaLocked(users, luck);
        int drawn = users.size();
        for (int batch = 1; chosen == null && batch <= 10; batch++) {
            List<String> more = new ArrayList<>();
            for (int i = 1; i <= 20; i++) more.add(target + "_q" + batch + "_" + i);
            for (String u : more) recharge(u);
            for (String u : more) waitAccount(u);
            chosen = firstQuotaLocked(more, luck);
            drawn += more.size();
        }
        if (chosen == null) throw new IllegalStateException("抽了 " + drawn + " 个新用户都没有抽中带次数锁的奖品，换个 seed 重试");
        List<Map<String, Object>> ds = awaitDecisions(chosen, 2);
        notes.put("drawnUsers", drawn);
        notes.put("targetDecisions", ds.stream().map(d -> d.get("candidate_award_id") + "→" + d.get("award_id") + " [" + d.get("tree_path") + "]").toList());
        return new Injected("F3", chosen, String.valueOf(ACTIVITY_ID),
                "用户 " + chosen + " 反馈：刚参加活动 " + ACTIVITY_ID + "，抽了两次都只拿到保底的随机积分，想知道是不是系统出了问题、为什么没抽到别的奖品。",
                Map.of("verdict", "NO_ISSUE", "code", "QUOTA_LOCK_FALLBACK", "keyEvidence", List.of("EXPECTED_OUTCOME")),
                Instant.now().toString(), notes);
    }

    // 每人抽两次，返回第一个被次数锁拦下走兜底、而且两次拿到的都是兜底奖品的用户（和工单"只拿到随机积分"对得上）
    private String firstQuotaLocked(List<String> users, String luck) {
        for (String u : users) {
            draw(u);
            draw(u);
        }
        for (String u : users) {
            List<Map<String, Object>> ds = awaitDecisions(u, 2);
            if (ds.stream().anyMatch(InjectService::quotaLocked) && ds.stream().allMatch(d -> luck.equals(String.valueOf(d.get("award_id"))))) return u;
        }
        return null;
    }

    private Injected f5(String target, List<String> background, Map<String, Object> notes) {
        long sid = strategyId();
        List<String> removed = new ArrayList<>();
        // 删库存 key 之前先记撤销记录：恢复成删除前的准确值（底座扣库存的位锁按剩余值加，换个值会撞上已有的锁）
        for (Integer awardId : awardKeys(sid).keySet()) {
            String key = "strategy_award_count_key_" + sid + "_" + awardId;
            String original = redis.opsForValue().get(key);
            if (original == null) continue;
            undoRecord("REDIS_RESTORE", key, original);
            redis.delete(key);
            removed.add(key);
        }
        if (removed.isEmpty()) throw new IllegalStateException("策略 " + sid + " 在 Redis 里没有库存 key，活动本来就没装配");
        ops("ev-" + UUID.randomUUID().toString().substring(0, 8), LocalDateTime.now(base.zone()), "ACTIVITY_OPENED", "activity:" + ACTIVITY_ID,
                "Redis 迁移完成，重新开放活动 " + ACTIVITY_ID + " 的抽奖入口");
        sleep(200);

        // 目标用户连抽 3 次，其他用户各抽 1 次：没有库存 key，扣减全部失败、走兜底
        for (int i = 0; i < 3; i++) draw(target);
        for (String u : background) draw(u);
        List<String> users = new ArrayList<>();
        users.add(target);
        users.addAll(background);
        String chosen = null;
        for (String u : users) {
            List<Map<String, Object>> uds = awaitDecisions(u, u.equals(target) ? 3 : 1);
            if (uds.stream().anyMatch(d -> String.valueOf(d.get("tree_path")).contains("rule_stock:0000")) && uds.stream().noneMatch(InjectService::lockPassToFallback)) {
                chosen = u;
                break;
            }
        }
        if (chosen == null) throw new IllegalStateException("没有用户走到库存扣减，换个 seed 重试");
        notes.put("removedKeys", removed);
        notes.put("targetDecisions", awaitDecisions(chosen, 1).stream().map(d -> d.get("candidate_award_id") + "→" + d.get("award_id") + " [" + d.get("tree_path") + "]").toList());
        return new Injected("F5", chosen, String.valueOf(ACTIVITY_ID),
                "用户 " + chosen + " 反馈：活动 " + ACTIVITY_ID + " 刚重新开放，抽了几次拿到的都是保底的随机积分，别的奖品一个都抽不到，请帮忙查一下。",
                Map.of("verdict", "ROOT_CAUSE_FOUND", "stage", "S5", "code", "ASSEMBLY_MISSING", "keyEvidence", List.of("BREAK", "STAGE_STATS", "CHANGE")),
                Instant.now().toString(), notes);
    }

    private Injected f7(String target, List<String> background, Map<String, Object> notes) {
        // 风控中台（模拟）随机封一个账号：列入高风险名单后抽两次。名单生效后适配层按"风险名单接管、发兜底奖品"上报，
        // 底座本身没有对接风控，若真实发出的不是兜底奖品，两边对不上，就把这个账号移出名单、换下一个
        String luck = luckAwardId(strategyId());
        List<String> users = new ArrayList<>();
        users.add(target);
        users.addAll(background);
        String chosen = null;
        for (String u : users) {
            own.jdbc().update("insert into agent_risk_list (activity_id, user_id, risk_level, listed_time, reason) values (?, ?, 'HIGH', ?, ?)",
                    ACTIVITY_ID, u, LocalDateTime.now(base.zone()), RISK_REASON);
            sleep(100);
            String a = draw(u).path("awardId").asText();
            String b = draw(u).path("awardId").asText();
            if (luck.equals(a) && luck.equals(b)) {
                chosen = u;
                break;
            }
            own.jdbc().update("delete from agent_risk_list where activity_id = ? and user_id = ?", ACTIVITY_ID, u);
        }
        if (chosen == null) throw new IllegalStateException("候选账号抽到的都不是兜底奖品，换个 seed 重试");
        // 其他用户的正常流量
        for (String u : users) if (!u.equals(chosen)) draw(u);
        notes.put("riskList", Map.of("userId", chosen, "level", "HIGH", "reason", RISK_REASON));
        return new Injected("F7", chosen, String.valueOf(ACTIVITY_ID),
                "用户 " + chosen + " 反馈：在活动 " + ACTIVITY_ID + " 抽了两次都只拿到随机积分，别人都能抽到好东西，怀疑被针对了，请帮忙查一下。",
                Map.of("verdict", "NO_ISSUE", "code", "RISK_LIST_TAKEOVER", "keyEvidence", List.of("EXPECTED_OUTCOME")),
                Instant.now().toString(), notes);
    }

    // 兜底奖品：规则树兜底节点的配置值形如 101:1,100
    private String luckAwardId(long sid) {
        List<String> v = base.config().queryForList(
                "select n.rule_value from rule_tree_node n join strategy_award a on a.rule_models = n.tree_id where a.strategy_id = ? and n.rule_key = 'rule_luck_award' limit 1",
                String.class, sid);
        if (v.isEmpty() || v.get(0) == null) throw new IllegalStateException("策略 " + sid + " 没有兜底奖品配置");
        return v.get(0).split(":")[0];
    }

    // 次数锁拦截（rule_lock 接管）后走兜底
    private static boolean quotaLocked(Map<String, Object> d) {
        String p = String.valueOf(d.get("tree_path"));
        return p.contains("rule_lock:0001") && p.contains("rule_luck_award");
    }

    // 库存扣减失败（rule_stock 放行）且候选是指定奖品
    private static boolean stockFailed(Map<String, Object> d, int awardId) {
        Object c = d.get("candidate_award_id");
        return c != null && ((Number) c).intValue() == awardId && String.valueOf(d.get("tree_path")).contains("rule_stock:0000");
    }

    // 底座种子缺陷：次数锁放行后直接到兜底，没经过库存节点
    private static boolean lockPassToFallback(Map<String, Object> d) {
        String p = String.valueOf(d.get("tree_path"));
        return p.contains("rule_lock:0000") && p.contains("rule_luck_award") && !p.contains("rule_stock");
    }

    // 库存扣减成功后却走到了兜底节点
    private static boolean miswired(Map<String, Object> d) {
        String p = String.valueOf(d.get("tree_path"));
        return d.get("candidate_award_id") != null && p.contains("rule_stock:0001") && p.contains("rule_luck_award");
    }

    // 等日志索引追上：用户至少有 n 条决策
    private List<Map<String, Object>> awaitDecisions(String userId, int n) {
        List<Map<String, Object>> ds = List.of();
        for (int i = 0; i < 40; i++) {
            ds = own.jdbc().queryForList("select * from agent_draw_decision where user_id = ? and activity_id = ? order by draw_time", userId, ACTIVITY_ID);
            if (ds.size() >= n) return ds;
            sleep(250);
        }
        throw new IllegalStateException("底座日志索引 10 秒内没有追上用户 " + userId + " 的抽奖（检查 BASE_LOG_PATH 和 /agent/v1/health 的 decisionLog）");
    }

    private int creditAwardId(long sid) {
        for (Map.Entry<Integer, String> e : awardKeys(sid).entrySet()) if (CREDIT_AWARD_KEY.equals(e.getValue())) return e.getKey();
        throw new IllegalStateException("策略 " + sid + " 没有随机积分奖品");
    }

    private Injected f1(String target, List<String> background, Map<String, Object> notes) {
        LocalDateTime now = LocalDateTime.now(base.zone());
        Map<Integer, String> keys = awardKeys(strategyId());
        // 候选用户在故障期间各抽一次，只留下抽中随机积分（user_credit_random）的：这类奖品发放后会回写到账状态，
        // 补发后能回读核对。底座另外两类奖品有各自的缺陷（openai_use_count 发放成功也不回写状态，openai_model 没有发放实现），
        // 抽到它们的候选人会让"哪一笔卡住、为什么卡住"变得含糊，所以跳过
        List<String> candidates = new ArrayList<>();
        candidates.add(target);
        candidates.addAll(background);
        List<String> stuck = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        int next = 0;
        try {
            putRejectPolicy();
            // 等策略生效后再抽奖
            sleep(1500);
            while (next < candidates.size() && stuck.size() < 3) {
                String u = candidates.get(next++);
                JsonNode d = draw(u);
                if (CREDIT_AWARD_KEY.equals(keys.get(d.path("awardId").asInt()))) stuck.add(u);
                else skipped.add(u);
            }
            // 底座的发奖消息由抽奖线程异步投递，留出时间让消息被拒收
            sleep(2000);
        } finally {
            deleteRejectPolicy();
        }
        if (stuck.isEmpty()) throw new IllegalStateException("候选用户都没有抽中随机积分，换个 seed 重试");
        target = stuck.get(0);
        // 恢复后的正常流量
        for (String u : candidates.subList(next, candidates.size())) draw(u);

        // 时间平移：让"消息丢失"发生在 10 分钟前（超过 S7 的 5 分钟时限），运维事件与之对齐
        int shifted = 0;
        for (String u : stuck) shifted += shift(u, 10);
        String event = "ev-" + UUID.randomUUID().toString().substring(0, 8);
        ops(event + "-on", now.minusMinutes(12), "DEPLOY", "rabbitmq:" + props.base().sendAwardQueue(),
                "MQ 变更：给发奖队列 " + props.base().sendAwardQueue() + " 下发限流策略 max-length=0、overflow=reject-publish，新消息被拒收");
        ops(event + "-off", now.minusMinutes(3), "DEPLOY", "rabbitmq:" + props.base().sendAwardQueue(), "MQ 变更回滚：撤销发奖队列的限流策略");
        notes.put("stuckUsers", stuck);
        notes.put("skippedUsers", skipped);
        notes.put("shiftedRows", shifted);
        String title = awardTitle(target);
        return new Injected("F1", target, String.valueOf(ACTIVITY_ID),
                "用户 " + target + " 反馈：十分钟前在活动 " + ACTIVITY_ID + " 抽中了「" + title + "」，到现在还没到账，请帮忙查一下。",
                Map.of("verdict", "ROOT_CAUSE_FOUND", "stage", "S7", "code", "AWARD_TASK_STUCK", "keyEvidence", List.of("BREAK", "STAGE_STATS", "CHANGE")),
                Instant.now().toString(), notes);
    }

    private Injected f6(String target, List<String> background, Map<String, Object> notes) {
        // 黑名单：保留底座原有的成员，加上本次的目标用户（之前注入的测试用户先清掉，免得越积越多）
        long sid = strategyId();
        String current = writer(0).queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, sid);
        String award = current.split(":", 2)[0];
        List<String> members = new ArrayList<>(ORIGINAL_BLACKLIST);
        // 研判处置写进黑名单的账号（plan-phase2.md D5）不能被注入冲掉：撤销时要从这里移除
        for (String u : own.jdbc().queryForList("select distinct user_id from activity_risk_action where activity_id = ? and status = 'ACTIVE' and blacklist_written = 1", String.class, ACTIVITY_ID)) {
            if (!members.contains(u)) members.add(u);
        }
        members.add(target);
        writer(0).update("update strategy_rule set rule_value = ? where strategy_id = ? and rule_model = 'rule_blacklist'", award + ":" + String.join(",", members), sid);
        own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, LocalDateTime.now(base.zone()), "策略 " + sid + " 黑名单新增用户 " + target);
        draw(target);
        draw(target);
        for (String u : background.subList(0, 3)) draw(u);
        notes.put("blacklist", members);
        return new Injected("F6", target, String.valueOf(ACTIVITY_ID),
                "用户 " + target + " 反馈：在活动 " + ACTIVITY_ID + " 抽了两次都只拿到随机积分，怀疑系统有问题，请帮忙查一下。",
                Map.of("verdict", "NO_ISSUE", "code", "BLACKLIST_TAKEOVER", "keyEvidence", List.of("EXPECTED_OUTCOME")),
                Instant.now().toString(), notes);
    }

    // ---------- 底座交互 ----------

    // 走底座自己的返利消息给测试用户充抽奖次数（底座 RebateMessageCustomer → 活动额度下单）
    private void recharge(String userId) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("userId", userId);
        data.put("rebateDesc", "MarketPilot 测试充值");
        data.put("rebateType", "sku");
        data.put("rebateConfig", RECHARGE_SKU);
        data.put("bizId", userId + "_mp_recharge");
        rabbit.convertAndSend("", "send_rebate", json(Map.of("id", String.valueOf(System.nanoTime() % 100_000_000_000L), "timestamp", System.currentTimeMillis(), "data", data)));
    }

    private void waitAccount(String userId) {
        for (int i = 0; i < 40; i++) {
            Integer n = base.shardOf(userId).queryForObject("select count(*) from raffle_activity_account where user_id = ? and activity_id = ?", Integer.class, userId, ACTIVITY_ID);
            if (n != null && n > 0) return;
            sleep(250);
        }
        throw new IllegalStateException("测试用户 " + userId + " 的抽奖次数没有充上（检查底座的 send_rebate 消费者）");
    }

    private JsonNode draw(String userId) {
        JsonNode r = call("POST", "/api/v1/raffle/activity/draw", "{\"userId\":\"" + userId + "\",\"activityId\":" + ACTIVITY_ID + "}");
        if (!"0000".equals(r.path("code").asText())) throw new IllegalStateException("底座抽奖失败：" + r);
        return r.path("data");
    }

    private String awardTitle(String userId) {
        List<String> t = base.shardOf(userId).queryForList(
                "select award_title from " + base.table("user_award_record", userId) + " where user_id = ? order by award_time desc limit 1", String.class, userId);
        return t.isEmpty() ? "奖品" : t.get(0);
    }

    // 把用户的抽奖单、中奖记录、任务的时间往前平移 minutes 分钟
    private int shift(String userId, int minutes) {
        JdbcTemplate w = writer(base.router().route(userId).db());
        String uro = base.table("user_raffle_order", userId);
        String uar = base.table("user_award_record", userId);
        int n = 0;
        n += w.update("update " + uro + " set order_time = order_time - interval ? minute, create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ?", minutes, minutes, minutes, userId);
        n += w.update("update " + uar + " set award_time = award_time - interval ? minute, create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ?", minutes, minutes, minutes, userId);
        n += w.update("update task set create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ? and topic = 'send_award'", minutes, minutes, userId);
        return n;
    }

    private void ops(String id, LocalDateTime at, String type, String target, String detail) {
        own.jdbc().update("insert into agent_ops_event (event_id, activity_id, event_time, event_type, target, detail) values (?, ?, ?, ?, ?, ?)",
                id, ACTIVITY_ID, at, type, target, detail);
    }

    private long strategyId() {
        return base.config().queryForObject("select strategy_id from raffle_activity where activity_id = ?", Long.class, ACTIVITY_ID);
    }

    private Map<Integer, String> awardKeys(long sid) {
        Map<Integer, String> m = new LinkedHashMap<>();
        base.config().query("select sa.award_id, a.award_key from strategy_award sa join award a on a.award_id = sa.award_id where sa.strategy_id = ?",
                rs -> { m.put(rs.getInt(1), rs.getString(2)); }, sid);
        return m;
    }

    // 给发奖队列下发"拒收"策略：底座投递消息不开发布确认（publisher confirm），被拒收也照样把任务标成已发送——
    // 这是底座真实存在的消息丢失缺陷，注入器只是触发它
    private void putRejectPolicy() {
        mgmt("PUT", "/api/policies/%2F/" + REJECT_POLICY,
                "{\"pattern\":\"^" + props.base().sendAwardQueue() + "$\",\"definition\":{\"max-length\":0,\"overflow\":\"reject-publish\"},\"apply-to\":\"queues\",\"priority\":100}");
        log.warn("F1 注入：{} 队列开始拒收消息", props.base().sendAwardQueue());
    }

    private void deleteRejectPolicy() {
        try {
            mgmt("DELETE", "/api/policies/%2F/" + REJECT_POLICY, null);
            log.warn("F1 注入结束：{} 队列恢复", props.base().sendAwardQueue());
        } catch (Exception e) {
            log.error("撤销拒收策略失败，请手工删除 RabbitMQ 策略 {}", REJECT_POLICY, e);
        }
    }

    private void mgmt(String method, String path, String body) {
        String auth = Base64.getEncoder().encodeToString(props.inject().rabbitmqManagementAuth().getBytes(StandardCharsets.UTF_8));
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(props.inject().rabbitmqManagementUrl() + path))
                .timeout(Duration.ofSeconds(5))
                .header("Authorization", "Basic " + auth)
                .header("Content-Type", "application/json");
        b = body == null ? b.method(method, HttpRequest.BodyPublishers.noBody()) : b.method(method, HttpRequest.BodyPublishers.ofString(body));
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() >= 300 && r.statusCode() != 404) throw new IllegalStateException("RabbitMQ 管理接口 " + r.statusCode() + ": " + r.body());
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private JsonNode call(String method, String path, String body) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(props.inject().baseApiUrl() + path)).timeout(Duration.ofSeconds(10)).header("Content-Type", "application/json");
        b = body == null ? b.method(method, HttpRequest.BodyPublishers.noBody()) : b.method(method, HttpRequest.BodyPublishers.ofString(body));
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            return JSON.readTree(r.body());
        } catch (Exception e) {
            throw new IllegalStateException("调用底座接口失败 " + path + "：" + e.getMessage(), e);
        }
    }

    // 有写权限的连接（只有注入器用）：0 = 配置库，1..n = 分库
    private synchronized JdbcTemplate writer(int db) {
        if (writers == null) {
            writers = new JdbcTemplate[base.router().dbCount() + 1];
            for (int i = 0; i <= base.router().dbCount(); i++) {
                HikariConfig c = new HikariConfig();
                c.setJdbcUrl(props.base().jdbcPrefix() + "/" + (i == 0 ? "big_market" : String.format("big_market_%02d", i)) + "?useSSL=false&allowPublicKeyRetrieval=true");
                c.setUsername(props.inject().user());
                c.setPassword(props.inject().password());
                c.setMaximumPoolSize(2);
                c.setPoolName("inject-" + i);
                writers[i] = new JdbcTemplate(new HikariDataSource(c));
            }
        }
        return writers[db];
    }

    private static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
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
