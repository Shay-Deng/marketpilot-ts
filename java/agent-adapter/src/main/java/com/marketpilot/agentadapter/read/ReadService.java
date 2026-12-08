package com.marketpilot.agentadapter.read;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.decision.DecisionLogIndexer;
import com.marketpilot.agentadapter.decision.DrawLogParser;
import com.marketpilot.agentadapter.es.EsClient;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

// 读端口在真实底座上的实现：出参形状与 packages/contracts/src/read-port.ts 一一对应，时间一律 UTC ISO。
// 底座没有的东西（决策日志、运维事件、风险名单、待发放）按下面的约定处理，并在 docs/progress.md 里说明：
//   S3 责任链 / S4 规则树：底座不落决策表，但应用日志里有每次抽奖的责任链和规则树节点结果；
//     由 DecisionLogIndexer 解析进 agent_draw_decision，优先用它；没有日志记录的订单按配置 + 中奖结果推断
//   S7 发奖任务：底座 task 表的 completed 只表示 MQ 已发出；"任务完成"以中奖记录变为 completed（已到账）为准
//   S8 入账：底座发积分只改账户余额、不落逐笔流水，中奖记录 completed 与加积分在同一事务，视为入账记录
@Service
public class ReadService {
    // 发放后会把中奖记录改成 completed 的奖品类型（底座 UserCreditRandomAward）
    private static final String CREDIT_AWARD_KEY = "user_credit_random";
    private static final ObjectMapper JSON = new ObjectMapper();

    private final BaseDb base;
    private final OwnDb own;
    private final EsClient es;
    private final StringRedisTemplate redis;
    private final AdapterProperties props;
    private final DecisionLogIndexer indexer;

    public ReadService(BaseDb base, OwnDb own, EsClient es, StringRedisTemplate redis, AdapterProperties props, DecisionLogIndexer indexer) {
        this.base = base;
        this.own = own;
        this.es = es;
        this.redis = redis;
        this.props = props;
        this.indexer = indexer;
    }

    private static String now() {
        return Instant.now().toString();
    }

    // ---------- 配置读取（底座配置库） ----------

    public record Activity(long activityId, String name, long strategyId, String state, LocalDateTime beginAt) {}

    public Activity activity(String activityId) {
        try {
            return base.config().queryForObject(
                    "select activity_id, activity_name, strategy_id, state, begin_date_time from raffle_activity where activity_id = ?",
                    (rs, i) -> new Activity(rs.getLong(1), rs.getString(2), rs.getLong(3), rs.getString(4), rs.getObject(5, LocalDateTime.class)),
                    Long.parseLong(activityId));
        } catch (EmptyResultDataAccessException e) {
            throw ApiException.notFound("活动 " + activityId + " 不存在");
        }
    }

    private Map<String, String> strategyRules(long strategyId) {
        Map<String, String> m = new HashMap<>();
        base.config().query("select rule_model, rule_value from strategy_rule where strategy_id = ? and award_id is null",
                rs -> {
                    m.put(rs.getString(1), rs.getString(2));
                },
                strategyId);
        return m;
    }

    // 黑名单：rule_value 形如 "101:user001,user002"，冒号前是黑名单用户拿到的奖品
    private record Blacklist(String awardId, Set<String> users) {}

    private Blacklist blacklist(long strategyId) {
        String v = strategyRules(strategyId).get("rule_blacklist");
        if (v == null || !v.contains(":")) return new Blacklist(null, Set.of());
        String[] p = v.split(":", 2);
        return new Blacklist(p[0], new HashSet<>(List.of(p[1].split(","))));
    }

    // 权重档位的最低门槛：rule_value 形如 "10:102,103 70:106,107"，抽奖次数达到门槛才进权重奖池
    private Integer minWeightThreshold(long strategyId) {
        String v = strategyRules(strategyId).get("rule_weight");
        if (v == null) return null;
        int min = Integer.MAX_VALUE;
        for (String part : v.trim().split("\\s+")) min = Math.min(min, Integer.parseInt(part.split(":")[0]));
        return min;
    }

    // 兜底奖品：规则树 rule_luck_award 节点的值，形如 "101:1,100"
    private String luckAward(long strategyId) {
        List<String> v = base.config().queryForList(
                "select n.rule_value from rule_tree_node n join strategy_award a on a.rule_models = n.tree_id "
                        + "where a.strategy_id = ? and n.rule_key = 'rule_luck_award' limit 1",
                String.class, strategyId);
        return v.isEmpty() || v.get(0) == null ? null : v.get(0).split(":")[0];
    }

    // ---------- S1 活动账户扣减 ----------

    public Map<String, Object> accountQuota(String userId, String activityId, String from, String to) {
        JdbcTemplate db = base.shardOf(userId);
        List<Map<String, Object>> acc = db.queryForList(
                "select total_count, total_count_surplus, day_count, day_count_surplus, month_count, month_count_surplus "
                        + "from raffle_activity_account where user_id = ? and activity_id = ?",
                userId, Long.parseLong(activityId));
        if (acc.isEmpty()) throw ApiException.notFound("用户 " + userId + " 在活动 " + activityId + " 没有账户");
        Map<String, Object> a = acc.get(0);
        LocalDate today = LocalDate.now(base.zone());
        Integer daySurplus = first(db.queryForList(
                "select day_count_surplus from raffle_activity_account_day where user_id = ? and activity_id = ? and day = ?",
                Integer.class, userId, Long.parseLong(activityId), today.toString()));
        Integer monthSurplus = first(db.queryForList(
                "select month_count_surplus from raffle_activity_account_month where user_id = ? and activity_id = ? and month = ?",
                Integer.class, userId, Long.parseLong(activityId), today.format(DateTimeFormatter.ofPattern("yyyy-MM"))));
        int dayLimit = ((Number) a.get("day_count")).intValue();
        int dayRemaining = daySurplus != null ? daySurplus : ((Number) a.get("day_count_surplus")).intValue();
        int monthRemaining = monthSurplus != null ? monthSurplus : ((Number) a.get("month_count_surplus")).intValue();

        // 底座在同一个事务里扣次数、写抽奖单，所以每笔抽奖单就是一次扣减
        List<Map<String, Object>> orders = db.queryForList(
                "select order_id, order_time from " + base.table("user_raffle_order", userId)
                        + " where user_id = ? and activity_id = ? and order_time >= ? and order_time < ? order by order_time desc",
                userId, Long.parseLong(activityId), base.local(from), base.local(to));
        List<Map<String, Object>> deductions = new ArrayList<>();
        // 从最近一笔往前推每笔扣减后的当日剩余（只对今天的单推算，更早的单记为 0）
        int after = dayRemaining;
        for (Map<String, Object> o : orders) {
            LocalDateTime at = (LocalDateTime) o.get("order_time");
            boolean isToday = at.toLocalDate().equals(today);
            deductions.add(0, Map.of(
                    "deductId", "D-" + o.get("order_id"),
                    "at", base.iso(at),
                    "orderId", o.get("order_id"),
                    "dayRemainingAfter", isToday ? after : 0));
            if (isToday) after++;
        }
        return ordered(
                "dataAsOf", now(),
                "totalRemaining", ((Number) a.get("total_count_surplus")).intValue(),
                "monthRemaining", monthRemaining,
                "dayRemaining", dayRemaining,
                "dayLimit", dayLimit,
                "deductions", deductions);
    }

    // ---------- S2 抽奖订单（优先查 ES，最近的变化以只读库为准） ----------

    public Map<String, Object> raffleOrder(String userId, String activityId, String from, String to) {
        Map<String, Map<String, Object>> byId = new LinkedHashMap<>();
        String source = "es";
        try {
            for (Map<String, Object> o : es.userRaffleOrders(userId, activityId, null, from, to, props.maxRows()).orders()) {
                byId.put((String) o.get("orderId"), o);
            }
        } catch (Exception e) {
            source = "mysql";
        }
        // ES 有秒级到分钟级同步延迟：最近 2 分钟内有变化的单和 ES 不可用时，都以只读库为准
        LocalDateTime recent = LocalDateTime.now(base.zone()).minusMinutes(2);
        String sql = "select order_id, order_time, order_state, strategy_id, update_time from " + base.table("user_raffle_order", userId)
                + " where user_id = ? and activity_id = ? and order_time >= ? and order_time < ?"
                + ("es".equals(source) ? " and update_time >= ?" : "");
        List<Object> args = new ArrayList<>(List.of(userId, Long.parseLong(activityId), base.local(from), base.local(to)));
        if ("es".equals(source)) args.add(recent);
        for (Map<String, Object> r : base.shardOf(userId).queryForList(sql, args.toArray())) {
            byId.put((String) r.get("order_id"), Map.of(
                    "orderId", r.get("order_id"),
                    "at", base.iso((LocalDateTime) r.get("order_time")),
                    "state", r.get("order_state"),
                    "strategyId", String.valueOf(r.get("strategy_id"))));
        }
        List<Map<String, Object>> orders = new ArrayList<>();
        for (Map<String, Object> o : byId.values()) {
            String state = String.valueOf(o.get("state")).toUpperCase();
            // 已作废的单不参与链路判断
            if (!state.equals("CREATE") && !state.equals("USED")) continue;
            orders.add(ordered("orderId", o.get("orderId"), "at", o.get("at"), "state", state, "strategyId", o.get("strategyId")));
        }
        orders.sort((x, y) -> ((String) x.get("at")).compareTo((String) y.get("at")));
        return ordered("dataAsOf", now(), "orders", orders);
    }

    // ---------- 抽奖决策索引（底座日志） ----------

    // 用户在本活动的已索引决策，按订单号；时间窗两端各放宽 1 分钟（日志时间与订单时间有毫秒级差异）
    private Map<String, DrawLogParser.Decision> loggedDecisions(String userId, String activityId, String from, String to) {
        Map<String, DrawLogParser.Decision> m = new HashMap<>();
        for (Map<String, Object> r : own.jdbc().queryForList(
                "select * from agent_draw_decision where user_id = ? and activity_id = ? and draw_time >= ? and draw_time < ? order by draw_time limit ?",
                userId, Long.parseLong(activityId), base.local(from).minusMinutes(1), base.local(to).plusMinutes(1), props.maxRows())) {
            DrawLogParser.Decision d = toDecision(r);
            m.put(d.orderId(), d);
        }
        return m;
    }

    private static DrawLogParser.Decision toDecision(Map<String, Object> r) {
        List<DrawLogParser.Step> path = new ArrayList<>();
        String p = (String) r.get("tree_path");
        if (p != null && !p.isBlank()) {
            for (String s : p.split(",")) {
                String[] kv = s.split(":", 2);
                path.add(new DrawLogParser.Step(kv[0], kv[1]));
            }
        }
        return new DrawLogParser.Decision(
                (String) r.get("order_id"),
                (String) r.get("user_id"),
                ((Number) r.get("activity_id")).longValue(),
                r.get("strategy_id") == null ? null : ((Number) r.get("strategy_id")).longValue(),
                (LocalDateTime) r.get("draw_time"),
                (String) r.get("chain_node"),
                r.get("chain_award_id") == null ? null : ((Number) r.get("chain_award_id")).intValue(),
                Boolean.TRUE.equals(r.get("takeover")) || (r.get("takeover") instanceof Number n && n.intValue() == 1),
                r.get("candidate_award_id") == null ? null : ((Number) r.get("candidate_award_id")).intValue(),
                (String) r.get("tree_id"),
                path,
                r.get("award_id") == null ? null : ((Number) r.get("award_id")).intValue());
    }

    // 规则树节点在对外契约里的 id：树 id + 节点，例如 tree_luck_award.rule_stock（策略下有多棵树，合并成一张图）
    private static String nodeId(String treeId, String ruleKey) {
        return treeId + "." + ruleKey;
    }

    // ---------- S3 责任链（优先用日志决策，没有时推断） ----------

    public Map<String, Object> chainDecision(String userId, String activityId, String from, String to) {
        Activity act = activity(activityId);
        Blacklist bl = blacklist(act.strategyId());
        Map<String, Object> risk = riskRow(userId, activityId);
        Integer weightMin = minWeightThreshold(act.strategyId());
        String luck = luckAward(act.strategyId());
        JdbcTemplate db = base.shardOf(userId);
        // 用户在本活动的累计已用抽奖次数，决定是否进入权重档位
        int used = count(db, "select count(*) from " + base.table("user_raffle_order", userId)
                + " where user_id = ? and activity_id = ? and order_state = 'used'", userId, Long.parseLong(activityId));
        Map<String, DrawLogParser.Decision> logged = loggedDecisions(userId, activityId, from, to);
        List<Map<String, Object>> decisions = new ArrayList<>();
        for (Map<String, Object> o : usedOrders(userId, activityId, from, to)) {
            String node;
            boolean takeover;
            String awardId = null;
            DrawLogParser.Decision ld = logged.get((String) o.get("order_id"));
            if (risk != null && !((LocalDateTime) o.get("order_time")).isBefore((LocalDateTime) risk.get("listed_time"))) {
                // 风控中台（模拟）：底座没有风险名单节点，名单在适配层自己的表里；名单生效之后的抽奖按"风险名单接管、发兜底奖品"上报
                node = "RISK_LIST";
                takeover = true;
                awardId = luck;
            } else if (ld != null && ld.chainNode() != null) {
                // 底座日志里的真实决策：黑名单、权重接管后直接返回，不进规则树
                node = ld.chainNode();
                takeover = ld.takeover();
                awardId = takeover && ld.awardId() != null ? String.valueOf(ld.awardId()) : null;
            } else if (bl.users().contains(userId)) {
                node = "BLACKLIST";
                takeover = true;
                awardId = bl.awardId();
            } else if (weightMin != null && used >= weightMin) {
                node = "WEIGHT";
                takeover = false;
            } else {
                node = "DEFAULT";
                takeover = false;
            }
            decisions.add(ordered("orderId", o.get("order_id"), "at", base.iso((LocalDateTime) o.get("order_time")), "node", node, "takeover", takeover, "awardId", awardId));
        }
        return ordered("dataAsOf", now(), "decisions", decisions);
    }

    // ---------- S4 规则树（优先用日志决策，没有时推断） ----------

    public Map<String, Object> treeDecision(String userId, String activityId, String from, String to) {
        Activity act = activity(activityId);
        boolean takenOver = blacklist(act.strategyId()).users().contains(userId);
        Map<String, Object> risk = riskRow(userId, activityId);
        LocalDateTime listedAt = risk == null ? null : (LocalDateTime) risk.get("listed_time");
        Map<String, DrawLogParser.Decision> logged = loggedDecisions(userId, activityId, from, to);
        List<Map<String, Object>> decisions = new ArrayList<>();
        Map<String, String> treeOfAward = new HashMap<>();
        base.config().query("select award_id, rule_models from strategy_award where strategy_id = ?",
                rs -> {
                    treeOfAward.put(rs.getString(1), rs.getString(2));
                },
                act.strategyId());
        for (Map<String, Object> r : awardRows(userId, activityId, from, to)) {
            // 风控中台（模拟）名单生效之后的单在责任链被接管，不进规则树
            if (listedAt != null && !((LocalDateTime) r.get("award_time")).isBefore(listedAt)) continue;
            DrawLogParser.Decision ld = logged.get((String) r.get("order_id"));
            if (ld != null && ld.chainNode() != null) {
                // 责任链接管的单不进规则树
                if (ld.takeover() || ld.candidateAwardId() == null) continue;
                List<String> path = new ArrayList<>();
                for (DrawLogParser.Step st : ld.path()) path.add(nodeId(ld.treeId(), st.node()));
                decisions.add(ordered(
                        "orderId", r.get("order_id"),
                        "at", base.iso(ld.at()),
                        "path", path,
                        "outcome", ld.fallback() ? "FALLBACK" : "AWARD",
                        "fallbackReason", ld.fallbackReason(),
                        "stockDeducted", ld.stockDeducted(),
                        "candidateAwardId", String.valueOf(ld.candidateAwardId()),
                        "awardId", String.valueOf(ld.awardId() != null ? ld.awardId() : r.get("award_id"))));
                continue;
            }
            // 没有日志记录：按中奖结果推断（视为正常抽中，责任链接管的单不进规则树）
            if (!takenOver) {
                String awardId = String.valueOf(r.get("award_id"));
                String tree = treeOfAward.get(awardId);
                List<String> path = treePath(tree).stream().map(k -> nodeId(tree, k)).toList();
                decisions.add(ordered(
                        "orderId", r.get("order_id"),
                        "at", base.iso((LocalDateTime) r.get("award_time")),
                        "path", path,
                        "outcome", "AWARD",
                        "fallbackReason", null,
                        "stockDeducted", true,
                        "candidateAwardId", awardId,
                        "awardId", awardId));
            }
        }
        decisions.sort((x, y) -> ((String) x.get("at")).compareTo((String) y.get("at")));
        return ordered("dataAsOf", now(), "decisions", decisions);
    }

    private List<String> treePath(String treeId) {
        if (treeId == null) return List.of();
        return base.config().queryForList("select rule_key from rule_tree_node where tree_id = ? order by id", String.class, treeId);
    }

    // ---------- S5 库存 ----------

    public Map<String, Object> stockSnapshot(String activityId, List<String> awardIds) {
        Activity act = activity(activityId);
        long sid = act.strategyId();
        List<Map<String, Object>> awards = new ArrayList<>();
        for (Map<String, Object> a : base.config().queryForList(
                "select award_id, award_count, award_count_surplus from strategy_award where strategy_id = ? order by sort", sid)) {
            String awardId = String.valueOf(a.get("award_id"));
            if (awardIds != null && !awardIds.isEmpty() && !awardIds.contains(awardId)) continue;
            int db = ((Number) a.get("award_count_surplus")).intValue();
            String key = "strategy_award_count_key_" + sid + "_" + awardId;
            String rv = redis.opsForValue().get(key);
            Integer redisRemaining = rv == null ? null : Integer.valueOf(rv);
            // 底座每扣一次库存，就用扣减后的剩余值 SETNX 一个"库存位锁" key_{剩余}；
            // 剩余落在 [Redis 剩余, 数据库剩余) 之间的锁 = 还没写回数据库的扣减流水。
            // 有人手工改小 Redis 时，减少量会比锁的数量多，这就是 S5 的 STOCK_MISMATCH
            // 只数离数据库剩余最近的 5000 个位置：正常情况下未写回的扣减远少于这个数
            int deductLog = 0;
            if (redisRemaining != null && db > redisRemaining) {
                List<String> keys = new ArrayList<>();
                for (int n = Math.max(redisRemaining, db - 5000); n < db; n++) keys.add(key + "_" + n);
                Long c = redis.countExistingKeys(keys);
                deductLog = c == null ? 0 : c.intValue();
            }
            awards.add(ordered(
                    "awardId", awardId,
                    // 以数据库剩余作为"写回基线"：Redis 从这个值开始扣
                    "initialStock", db,
                    "redisRemaining", redisRemaining,
                    "dbRemaining", db,
                    "deductLogCount", deductLog,
                    "lastDeductAt", null,
                    // 底座的库存位锁值是固定的 "lock"，对不上订单，所以不对外报告
                    "slotLocks", List.of()));
        }
        return ordered("dataAsOf", now(), "awards", awards);
    }

    // ---------- S6 中奖记录 ----------

    public Map<String, Object> awardRecord(String userId, String activityId, String from, String to) {
        Activity act = activity(activityId);
        Blacklist bl = blacklist(act.strategyId());
        boolean blacklisted = bl.users().contains(userId);
        Map<String, DrawLogParser.Decision> logged = loggedDecisions(userId, activityId, from, to);
        List<Map<String, Object>> records = new ArrayList<>();
        List<Map<String, Object>> rows = awardRows(userId, activityId, from, to);
        Map<String, Delivery> delivered = deliveries(userId, rows, from, to);
        for (Map<String, Object> r : rows) {
            String awardId = String.valueOf(r.get("award_id"));
            DrawLogParser.Decision ld = logged.get((String) r.get("order_id"));
            // 有日志决策时：走了兜底节点，或被黑名单接管，才是兜底奖品
            boolean fallback = ld != null && ld.chainNode() != null
                    ? ld.fallback() || "BLACKLIST".equals(ld.chainNode())
                    : blacklisted && awardId.equals(bl.awardId());
            records.add(ordered(
                    "orderId", r.get("order_id"),
                    "awardId", awardId,
                    "at", base.iso((LocalDateTime) r.get("award_time")),
                    "state", "COMPLETED".equals(delivered.get((String) r.get("order_id")).state()) ? "COMPLETED" : "CREATE",
                    "isFallback", fallback));
        }
        return ordered("dataAsOf", now(), "records", records);
    }

    // ---------- S7 发奖任务 ----------

    public Map<String, Object> awardTask(String userId, String activityId, String from, String to) {
        List<Map<String, Object>> rows = awardRows(userId, activityId, from, to);
        Map<String, Delivery> delivered = deliveries(userId, rows, from, to);
        List<Map<String, Object>> tasks = new ArrayList<>();
        for (Map<String, Object> r : rows) {
            Delivery d = delivered.get((String) r.get("order_id"));
            if (d.taskId() == null) continue;
            tasks.add(ordered(
                    "taskId", d.taskId(),
                    "orderId", r.get("order_id"),
                    "awardId", String.valueOf(r.get("award_id")),
                    "createdAt", base.iso(d.createdAt()),
                    "updatedAt", base.iso(d.at()),
                    "state", d.state(),
                    "retryCount", 0));
        }
        tasks.sort(Comparator.comparing(t -> (String) t.get("createdAt")));
        return ordered("dataAsOf", now(), "tasks", tasks);
    }

    // 发放后会回写中奖记录的奖品（积分类）
    private Set<Integer> creditAwardIds() {
        return new HashSet<>(base.config().queryForList("select award_id from award where award_key = ?", Integer.class, CREDIT_AWARD_KEY));
    }

    // 一笔中奖的发放状态
    private record Delivery(String taskId, LocalDateTime createdAt, String state, LocalDateTime at) {}

    // 每笔中奖是否到账：
    //   积分类奖品（user_credit_random）发放后底座会把中奖记录改成 completed，以中奖记录为准；
    //     发奖任务 completed 只说明消息已投递，消费端失败（F1）时任务是 completed、中奖记录仍是 create
    //   其他奖品（openai_use_count / openai_model）调外部接口发放，底座发完不回写中奖记录（一直是 create），
    //     只能以发奖任务表为准；消费端失败在只读数据里看不出来，这是底座数据的边界，F1 只注入积分类奖品
    private Map<String, Delivery> deliveries(String userId, List<Map<String, Object>> awards, String from, String to) {
        Map<String, Delivery> out = new HashMap<>();
        if (awards.isEmpty()) return out;
        Set<Integer> credit = creditAwardIds();
        Map<String, Map<String, Object>> taskByOrder = new HashMap<>();
        // 任务可能比中奖时间稍晚创建，窗口右端放宽 1 小时
        for (Map<String, Object> t : base.shardOf(userId).queryForList(
                "select message_id, message, state, create_time, update_time from task "
                        + "where user_id = ? and topic = 'send_award' and create_time >= ? and create_time < ? order by create_time",
                userId, base.local(from), base.local(to).plusHours(1))) {
            taskByOrder.put(parse((String) t.get("message")).path("data").path("orderId").asText(), t);
        }
        for (Map<String, Object> r : awards) {
            String orderId = (String) r.get("order_id");
            Map<String, Object> t = taskByOrder.get(orderId);
            String taskState = t == null ? null : (String) t.get("state");
            boolean isCredit = credit.contains(((Number) r.get("award_id")).intValue());
            String state;
            LocalDateTime at;
            if (isCredit && "completed".equals(r.get("award_state"))) {
                state = "COMPLETED";
                // 到账时间取中奖记录的更新时间
                at = (LocalDateTime) r.get("update_time");
            } else if (!isCredit && "completed".equals(taskState)) {
                state = "COMPLETED";
                at = (LocalDateTime) t.get("update_time");
            } else {
                state = "fail".equals(taskState) ? "FAIL" : "CREATE";
                at = t == null ? null : (LocalDateTime) t.get("update_time");
            }
            out.put(orderId, new Delivery(
                    t == null ? null : String.valueOf(t.get("message_id")),
                    t == null ? null : (LocalDateTime) t.get("create_time"),
                    state, at));
        }
        return out;
    }

    // ---------- S8 发奖结果 ----------

    public Map<String, Object> rewardLedger(String userId, String activityId, String from, String to) {
        List<Map<String, Object>> entries = new ArrayList<>();
        List<Map<String, Object>> rows = awardRows(userId, activityId, from, to);
        Map<String, Delivery> delivered = deliveries(userId, rows, from, to);
        for (Map<String, Object> r : rows) {
            Delivery d = delivered.get((String) r.get("order_id"));
            if (!"COMPLETED".equals(d.state())) continue;
            entries.add(ordered(
                    "ledgerId", "L-" + r.get("order_id"),
                    "orderId", r.get("order_id"),
                    "awardId", String.valueOf(r.get("award_id")),
                    // 底座不记逐笔金额（随机积分只加到账户余额上），所以不给 amount，不拿 0 冒充
                    "at", base.iso(d.at())));
        }
        return ordered("dataAsOf", now(), "entries", entries);
    }

    // ---------- 补充方法 ----------

    public Map<String, Object> activityConfig(String activityId) {
        Activity act = activity(activityId);
        long sid = act.strategyId();
        String luck = luckAward(sid);
        List<Map<String, Object>> awards = new ArrayList<>();
        // 策略下用到的全部规则树；主树 = 中奖概率最高的奖品用的那棵
        Set<String> trees = new LinkedHashSet<>();
        String mainTree = null;
        double mainRate = -1;
        for (Map<String, Object> a : base.config().queryForList(
                "select award_id, award_title, award_rate, rule_models from strategy_award where strategy_id = ? order by sort", sid)) {
            String awardId = String.valueOf(a.get("award_id"));
            String tree = (String) a.get("rule_models");
            if (tree != null && !tree.isBlank()) {
                trees.add(tree);
                double rate = ((Number) a.get("award_rate")).doubleValue();
                if (rate > mainRate) {
                    mainRate = rate;
                    mainTree = tree;
                }
            }
            // 中奖概率低于 1% 的视为高价值奖品
            boolean high = ((Number) a.get("award_rate")).doubleValue() < 0.01;
            awards.add(ordered("awardId", awardId, "name", a.get("award_title"), "highValue", high, "isFallback", awardId.equals(luck)));
        }
        // 契约里只有一棵树：把策略下的几棵树合并成一张图，节点 id 带上树 id（tree_lock_1.rule_lock），根取主树的根。
        // 这样规则树静态检查能看到每一棵树的连线
        List<Map<String, Object>> nodes = new ArrayList<>();
        List<Map<String, Object>> edges = new ArrayList<>();
        int lockThreshold = 0;
        for (String treeId : trees) {
            for (Map<String, Object> n : base.config().queryForList("select rule_key, rule_value from rule_tree_node where tree_id = ? order by id", treeId)) {
                String k = (String) n.get("rule_key");
                nodes.add(Map.of("id", nodeId(treeId, k), "type", k.toUpperCase()));
                // 次数锁门槛：取第一棵带次数锁的树
                if (lockThreshold == 0 && "rule_lock".equals(k) && n.get("rule_value") != null) lockThreshold = Integer.parseInt((String) n.get("rule_value"));
            }
            for (Map<String, Object> l : base.config().queryForList(
                    "select rule_node_from, rule_node_to, rule_limit_value from rule_tree_node_line where tree_id = ? order by id", treeId)) {
                edges.add(Map.of("from", nodeId(treeId, (String) l.get("rule_node_from")), "to", nodeId(treeId, (String) l.get("rule_node_to")), "when", l.get("rule_limit_value")));
            }
        }
        String root = "rule_luck_award";
        if (mainTree != null) {
            List<String> r = base.config().queryForList("select tree_node_rule_key from rule_tree where tree_id = ?", String.class, mainTree);
            if (!r.isEmpty()) root = nodeId(mainTree, r.get(0));
        }
        List<Map<String, Object>> changes = new ArrayList<>();
        for (Map<String, Object> c : own.jdbc().queryForList(
                "select change_id, change_time, summary from agent_config_change where activity_id = ? order by change_time", Long.parseLong(activityId))) {
            changes.add(Map.of("changeId", c.get("change_id"), "at", base.iso((LocalDateTime) c.get("change_time")), "summary", c.get("summary")));
        }
        String state = switch (act.state()) {
            case "open" -> "OPEN";
            case "create" -> "CREATE";
            default -> "CLOSED";
        };
        return ordered(
                "dataAsOf", now(),
                "activityId", activityId,
                "strategyId", String.valueOf(sid),
                "state", state,
                "openAt", base.iso(act.beginAt()),
                "lockThreshold", lockThreshold,
                "ruleTree", ordered("root", root, "nodes", nodes, "edges", edges),
                "awards", awards,
                "changes", changes);
    }

    public Map<String, Object> assemblyStatus(String activityId) {
        Activity act = activity(activityId);
        // 装配后 Redis 里有策略缓存和每个奖品的库存 key
        boolean strategy = Boolean.TRUE.equals(redis.hasKey("big_market_strategy_key_" + act.strategyId()));
        List<String> awardIds = base.config().queryForList("select award_id from strategy_award where strategy_id = ?", String.class, act.strategyId());
        List<String> keys = awardIds.stream().map(a -> "strategy_award_count_key_" + act.strategyId() + "_" + a).toList();
        Long present = keys.isEmpty() ? 0L : redis.countExistingKeys(keys);
        boolean assembled = strategy && present != null && present == keys.size();
        List<LocalDateTime> at = own.jdbc().queryForList(
                "select max(event_time) from agent_ops_event where activity_id = ? and event_type = 'ACTIVITY_ASSEMBLED'", LocalDateTime.class, Long.parseLong(activityId));
        return ordered("dataAsOf", now(), "activityId", activityId, "assembled", assembled, "assembledAt", assembled && !at.isEmpty() ? base.iso(at.get(0)) : null);
    }

    private Map<String, Object> riskRow(String userId, String activityId) {
        List<Map<String, Object>> r = own.jdbc().queryForList(
                "select risk_level, listed_time, reason from agent_risk_list where activity_id = ? and user_id = ?", Long.parseLong(activityId), userId);
        return r.isEmpty() ? null : r.get(0);
    }

    public Map<String, Object> riskListMembership(String userId, String activityId) {
        Map<String, Object> r = riskRow(userId, activityId);
        if (r == null) return ordered("dataAsOf", now(), "listed", false, "level", null, "listedAt", null, "reason", null);
        return ordered("dataAsOf", now(), "listed", true, "level", r.get("risk_level"), "listedAt", base.iso((LocalDateTime) r.get("listed_time")), "reason", r.get("reason"));
    }

    public Map<String, Object> awardHold(String userId, String activityId, String from, String to) {
        List<Map<String, Object>> holds = new ArrayList<>();
        for (Map<String, Object> h : own.jdbc().queryForList(
                "select order_id, award_id, status, create_time, release_time from agent_award_hold "
                        + "where user_id = ? and activity_id = ? and create_time >= ? and create_time < ? order by create_time",
                userId, Long.parseLong(activityId), base.local(from), base.local(to))) {
            holds.add(ordered(
                    "orderId", h.get("order_id"),
                    "awardId", String.valueOf(h.get("award_id")),
                    "status", h.get("status"),
                    "createdAt", base.iso((LocalDateTime) h.get("create_time")),
                    "releaseAt", base.iso((LocalDateTime) h.get("release_time"))));
        }
        return ordered("dataAsOf", now(), "holds", holds);
    }

    // 同时段同阶段聚合：遍历全部分库分表（按活动查必须跨分片）
    public Map<String, Object> stageStats(String activityId, String stage, String from, String to) {
        if (indexer.enabled() && Set.of("S3", "S4", "S5").contains(stage)) return decisionStageStats(activityId, stage, from, to);
        long aid = Long.parseLong(activityId);
        LocalDateTime f = base.local(from);
        LocalDateTime t = base.local(to);
        Set<String> total = new HashSet<>();
        Set<String> bad = new HashSet<>();
        String definition;
        LocalDateTime stuckBefore = LocalDateTime.now(base.zone()).minusMinutes(props.awardTaskTimeoutMin());
        Set<Integer> creditIds = "S7".equals(stage) ? creditAwardIds() : Set.of();
        for (int d = 1; d <= base.router().dbCount(); d++) {
            JdbcTemplate db = base.shard(d);
            for (int tb = 0; tb < base.router().tbCount(); tb++) {
                String suffix = String.format("_%03d", tb);
                switch (stage) {
                    case "S2" -> {
                        total.addAll(db.queryForList("select distinct user_id from user_raffle_order" + suffix
                                + " where activity_id = ? and order_time >= ? and order_time < ?", String.class, aid, f, t));
                        bad.addAll(db.queryForList("select distinct o.user_id from user_raffle_order" + suffix + " o where o.activity_id = ? "
                                + "and o.order_time >= ? and o.order_time < ? and o.order_state = 'used' and not exists "
                                + "(select 1 from user_award_record" + suffix + " r where r.user_id = o.user_id and r.order_id = o.order_id)",
                                String.class, aid, f, t));
                    }
                    case "S6" -> {
                        total.addAll(awardUsers(db, suffix, aid, f, t, ""));
                        bad.addAll(db.queryForList("select distinct r.user_id from user_award_record" + suffix + " r where r.activity_id = ? "
                                + "and r.award_time >= ? and r.award_time < ? and not exists (select 1 from task k where k.user_id = r.user_id "
                                + "and k.topic = 'send_award' and k.message like concat('%\"orderId\":\"', r.order_id, '\"%'))",
                                String.class, aid, f, t));
                    }
                    default -> {
                        total.addAll(awardUsers(db, suffix, aid, f, t, ""));
                        if ("S7".equals(stage)) {
                            // 只看积分类奖品：其他奖品底座不回写中奖记录，create 不代表没到账
                            for (Integer awardId : creditIds) {
                                bad.addAll(db.queryForList("select distinct user_id from user_award_record" + suffix
                                        + " where activity_id = ? and award_id = ? and award_time >= ? and award_time < ? and award_state = 'create' and award_time < ?",
                                        String.class, aid, awardId, f, t, stuckBefore));
                            }
                        }
                    }
                }
            }
        }
        definition = switch (stage) {
            case "S2" -> "抽奖单已使用但没有中奖记录的用户";
            case "S6" -> "有中奖记录但没有发奖任务的用户";
            case "S7" -> "积分奖品中奖超过 " + props.awardTaskTimeoutMin() + " 分钟仍未到账（中奖记录仍为 create）的用户；OpenAI 类奖品底座不回写到账状态，不计入";
            case "S1" -> "底座在同一事务里扣次数和写抽奖单，不会出现扣了次数没订单；固定为 0";
            default -> "该阶段在真实底座上没有逐用户的异常口径（S3/S4/S5 需要开启底座日志索引 BASE_LOG_PATH，S8 与 S7 同事务）；固定为 0";
        };
        return ordered("dataAsOf", now(), "stage", stage, "totalUsers", total.size(), "anomalousUsers", bad.size(), "anomalyDefinition", definition);
    }

    // S3 / S4 / S5 的同时段聚合：基于底座日志解析出的抽奖决策
    private Map<String, Object> decisionStageStats(String activityId, String stage, String from, String to) {
        long aid = Long.parseLong(activityId);
        Activity act = activity(activityId);
        // 候选奖品的数据库剩余库存：库存检查失败时数据库里还有货，说明 Redis 和数据库对不上
        Map<Integer, Integer> dbSurplus = new HashMap<>();
        base.config().query("select award_id, award_count_surplus from strategy_award where strategy_id = ?",
                rs -> {
                    dbSurplus.put(rs.getInt(1), rs.getInt(2));
                },
                act.strategyId());
        Set<String> total = new HashSet<>();
        Set<String> bad = new HashSet<>();
        for (Map<String, Object> r : own.jdbc().queryForList(
                "select * from agent_draw_decision where activity_id = ? and draw_time >= ? and draw_time < ?", aid, base.local(from), base.local(to))) {
            DrawLogParser.Decision d = toDecision(r);
            if ("S3".equals(stage)) {
                total.add(d.userId());
                if (d.takeover() && !d.path().isEmpty()) bad.add(d.userId());
                continue;
            }
            if (d.takeover()) continue;
            total.add(d.userId());
            if ("S4".equals(stage) && d.fallback() && d.fallbackReason() == null) bad.add(d.userId());
            if ("S5".equals(stage) && d.stockFailed() && dbSurplus.getOrDefault(d.candidateAwardId(), 0) > 0) bad.add(d.userId());
        }
        String definition = switch (stage) {
            case "S3" -> "被责任链接管却仍进入规则树的用户（底座日志）";
            case "S4" -> "走了兜底奖品、但既不是次数锁拦截也不是库存不足的用户（底座日志）";
            default -> "库存检查失败走兜底、而数据库里该奖品仍有剩余库存的用户（底座日志 + 配置库）";
        };
        return ordered("dataAsOf", now(), "stage", stage, "totalUsers", total.size(), "anomalousUsers", bad.size(), "anomalyDefinition", definition);
    }

    private List<String> awardUsers(JdbcTemplate db, String suffix, long aid, LocalDateTime f, LocalDateTime t, String extra) {
        return db.queryForList("select distinct user_id from user_award_record" + suffix
                + " where activity_id = ? and award_time >= ? and award_time < ?" + extra, String.class, aid, f, t);
    }

    // 活动维度的出奖分布（design §工作流③ 概率类投诉）：配置概率读 strategy_award.award_rate；
    // 实际出奖只统计责任链走默认抽奖（DEFAULT）的抽奖，按规则树接管前按概率抽中的奖品（chain_award_id）计数。
    // 次数锁、库存不足走兜底是规则树的正常行为，不算概率偏离；黑名单、权重接管的抽奖不按全量概率表抽，计入 excluded
    public Map<String, Object> drawDistribution(String activityId, String from, String to) {
        long aid = Long.parseLong(activityId);
        Activity act = activity(activityId);
        Map<Integer, Long> drawn = new HashMap<>();
        long sampled = 0;
        long excluded = 0;
        for (Map<String, Object> r : own.jdbc().queryForList(
                "select chain_node, chain_award_id, count(*) as n from agent_draw_decision "
                        + "where activity_id = ? and draw_time >= ? and draw_time < ? group by chain_node, chain_award_id",
                aid, base.local(from), base.local(to))) {
            long n = ((Number) r.get("n")).longValue();
            Object award = r.get("chain_award_id");
            if ("DEFAULT".equals(r.get("chain_node")) && award != null) {
                drawn.merge(((Number) award).intValue(), n, Long::sum);
                sampled += n;
            } else {
                excluded += n;
            }
        }
        List<Map<String, Object>> cells = new ArrayList<>();
        for (Map<String, Object> a : base.config().queryForList(
                "select award_id, award_rate from strategy_award where strategy_id = ? order by sort, award_id", act.strategyId())) {
            int awardId = ((Number) a.get("award_id")).intValue();
            cells.add(ordered("awardId", String.valueOf(awardId), "configuredRate", ((Number) a.get("award_rate")).doubleValue(),
                    "drawn", drawn.getOrDefault(awardId, 0L)));
            drawn.remove(awardId);
        }
        // 抽中了配置里没有的奖品：配置概率记 0，检验会直接判偏离
        for (Map.Entry<Integer, Long> e : drawn.entrySet()) {
            cells.add(ordered("awardId", String.valueOf(e.getKey()), "configuredRate", 0.0, "drawn", e.getValue()));
        }
        return ordered("dataAsOf", now(), "activityId", activityId, "sampled", sampled, "excluded", excluded, "cells", cells);
    }

    public Map<String, Object> opsEvents(String activityId, String from, String to) {
        List<Map<String, Object>> events = new ArrayList<>();
        for (Map<String, Object> e : own.jdbc().queryForList(
                "select event_id, event_time, event_type, target, detail from agent_ops_event "
                        + "where (activity_id = ? or activity_id is null) and event_time >= ? and event_time < ? order by event_time",
                Long.parseLong(activityId), base.local(from), base.local(to))) {
            events.add(ordered("eventId", e.get("event_id"), "at", base.iso((LocalDateTime) e.get("event_time")), "type", e.get("event_type"), "target", e.get("target"), "detail", e.get("detail")));
        }
        return ordered("dataAsOf", now(), "events", events);
    }

    // ---------- 公共查询 ----------

    private List<Map<String, Object>> usedOrders(String userId, String activityId, String from, String to) {
        return base.shardOf(userId).queryForList(
                "select order_id, order_time from " + base.table("user_raffle_order", userId)
                        + " where user_id = ? and activity_id = ? and order_state = 'used' and order_time >= ? and order_time < ? order by order_time",
                userId, Long.parseLong(activityId), base.local(from), base.local(to));
    }

    public List<Map<String, Object>> awardRows(String userId, String activityId, String from, String to) {
        return base.shardOf(userId).queryForList(
                "select order_id, award_id, award_title, award_time, award_state, update_time from " + base.table("user_award_record", userId)
                        + " where user_id = ? and activity_id = ? and award_time >= ? and award_time < ? order by award_time",
                userId, Long.parseLong(activityId), base.local(from), base.local(to));
    }

    private static int count(JdbcTemplate db, String sql, Object... args) {
        Integer n = db.queryForObject(sql, Integer.class, args);
        return n == null ? 0 : n;
    }

    private static <T> T first(List<T> l) {
        return l.isEmpty() ? null : l.get(0);
    }

    private static JsonNode parse(String s) {
        try {
            return JSON.readTree(s);
        } catch (Exception e) {
            return JSON.createObjectNode();
        }
    }

    // 保持字段顺序、允许 null 值的 Map（Map.of 不允许 null）
    static Map<String, Object> ordered(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
