package com.marketpilot.agentadapter.read;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.es.EsClient;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

// 读端口在真实底座上的实现：出参形状与 packages/contracts/src/read-port.ts 一一对应，时间一律 UTC ISO。
// 底座没有的东西（决策日志、运维事件、风险名单、待发放）按下面的约定处理，并在 docs/progress.md 里说明：
//   S3 责任链 / S4 规则树：底座不落决策日志，按配置 + 中奖结果推断
//   S7 发奖任务：底座 task 表的 completed 只表示 MQ 已发出；"任务完成"以中奖记录变为 completed（已到账）为准
//   S8 入账：底座发积分只改账户余额、不落逐笔流水，中奖记录 completed 与加积分在同一事务，视为入账记录
@Service
public class ReadService {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final BaseDb base;
    private final OwnDb own;
    private final EsClient es;
    private final StringRedisTemplate redis;
    private final AdapterProperties props;

    public ReadService(BaseDb base, OwnDb own, EsClient es, StringRedisTemplate redis, AdapterProperties props) {
        this.base = base;
        this.own = own;
        this.es = es;
        this.redis = redis;
        this.props = props;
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

    // ---------- S3 责任链（推断） ----------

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
        List<Map<String, Object>> decisions = new ArrayList<>();
        for (Map<String, Object> o : usedOrders(userId, activityId, from, to)) {
            String node;
            boolean takeover;
            String awardId = null;
            if (bl.users().contains(userId)) {
                node = "BLACKLIST";
                takeover = true;
                awardId = bl.awardId();
            } else if (risk != null) {
                node = "RISK_LIST";
                takeover = true;
                awardId = luck;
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

    // ---------- S4 规则树（推断） ----------

    public Map<String, Object> treeDecision(String userId, String activityId, String from, String to) {
        Activity act = activity(activityId);
        boolean takenOver = blacklist(act.strategyId()).users().contains(userId) || riskRow(userId, activityId) != null;
        List<Map<String, Object>> decisions = new ArrayList<>();
        // 责任链接管的单不进规则树
        if (!takenOver) {
            Map<String, String> treeOfAward = new HashMap<>();
            base.config().query("select award_id, rule_models from strategy_award where strategy_id = ?",
                    rs -> {
                        treeOfAward.put(rs.getString(1), rs.getString(2));
                    },
                    act.strategyId());
            for (Map<String, Object> r : awardRows(userId, activityId, from, to)) {
                String awardId = String.valueOf(r.get("award_id"));
                List<String> path = treePath(treeOfAward.get(awardId));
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
            int deductLog = 0;
            if (redisRemaining != null && db > redisRemaining && db - redisRemaining <= 5000) {
                List<String> keys = new ArrayList<>();
                for (int n = redisRemaining; n < db; n++) keys.add(key + "_" + n);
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
        List<Map<String, Object>> records = new ArrayList<>();
        for (Map<String, Object> r : awardRows(userId, activityId, from, to)) {
            String awardId = String.valueOf(r.get("award_id"));
            records.add(ordered(
                    "orderId", r.get("order_id"),
                    "awardId", awardId,
                    "at", base.iso((LocalDateTime) r.get("award_time")),
                    "state", "completed".equals(r.get("award_state")) ? "COMPLETED" : "CREATE",
                    "isFallback", blacklisted && awardId.equals(bl.awardId())));
        }
        return ordered("dataAsOf", now(), "records", records);
    }

    // ---------- S7 发奖任务 ----------

    public Map<String, Object> awardTask(String userId, String activityId, String from, String to) {
        Map<String, Map<String, Object>> recordByOrder = new HashMap<>();
        for (Map<String, Object> r : awardRows(userId, activityId, from, to)) recordByOrder.put((String) r.get("order_id"), r);
        List<Map<String, Object>> tasks = new ArrayList<>();
        if (recordByOrder.isEmpty()) return ordered("dataAsOf", now(), "tasks", tasks);
        // 任务可能比中奖时间稍晚创建，窗口右端放宽 1 小时
        List<Map<String, Object>> rows = base.shardOf(userId).queryForList(
                "select message_id, message, state, create_time, update_time from task "
                        + "where user_id = ? and topic = 'send_award' and create_time >= ? and create_time < ? order by create_time",
                userId, base.local(from), base.local(to).plusHours(1));
        for (Map<String, Object> t : rows) {
            JsonNode data = parse((String) t.get("message")).path("data");
            String orderId = data.path("orderId").asText();
            Map<String, Object> rec = recordByOrder.get(orderId);
            if (rec == null) continue;
            String state = "completed".equals(rec.get("award_state")) ? "COMPLETED" : "fail".equals(t.get("state")) ? "FAIL" : "CREATE";
            tasks.add(ordered(
                    "taskId", String.valueOf(t.get("message_id")),
                    "orderId", orderId,
                    "awardId", data.path("awardId").asText(),
                    "createdAt", base.iso((LocalDateTime) t.get("create_time")),
                    // 到账时间取中奖记录的更新时间，没到账取任务自己的更新时间
                    "updatedAt", base.iso((LocalDateTime) ("COMPLETED".equals(state) ? rec.get("update_time") : t.get("update_time"))),
                    "state", state,
                    "retryCount", 0));
        }
        return ordered("dataAsOf", now(), "tasks", tasks);
    }

    // ---------- S8 发奖结果 ----------

    public Map<String, Object> rewardLedger(String userId, String activityId, String from, String to) {
        List<Map<String, Object>> entries = new ArrayList<>();
        for (Map<String, Object> r : awardRows(userId, activityId, from, to)) {
            if (!"completed".equals(r.get("award_state"))) continue;
            entries.add(ordered(
                    "ledgerId", "L-" + r.get("order_id"),
                    "orderId", r.get("order_id"),
                    "awardId", String.valueOf(r.get("award_id")),
                    "at", base.iso((LocalDateTime) r.get("update_time")),
                    // 底座不记逐笔金额（随机积分只加到账户余额上）
                    "amount", 0));
        }
        return ordered("dataAsOf", now(), "entries", entries);
    }

    // ---------- 补充方法 ----------

    public Map<String, Object> activityConfig(String activityId) {
        Activity act = activity(activityId);
        long sid = act.strategyId();
        String luck = luckAward(sid);
        List<Map<String, Object>> awards = new ArrayList<>();
        String lockTree = null;
        for (Map<String, Object> a : base.config().queryForList(
                "select award_id, award_title, award_rate, rule_models from strategy_award where strategy_id = ? order by sort", sid)) {
            String awardId = String.valueOf(a.get("award_id"));
            String tree = (String) a.get("rule_models");
            if (lockTree == null && tree != null && tree.startsWith("tree_lock")) lockTree = tree;
            // 中奖概率低于 1% 的视为高价值奖品
            boolean high = ((Number) a.get("award_rate")).doubleValue() < 0.01;
            awards.add(ordered("awardId", awardId, "name", a.get("award_title"), "highValue", high, "isFallback", awardId.equals(luck)));
        }
        // 契约里只有一棵树：取第一棵带次数锁的树
        String treeId = lockTree != null ? lockTree : "tree_luck_award";
        List<Map<String, Object>> nodes = new ArrayList<>();
        int lockThreshold = 0;
        for (Map<String, Object> n : base.config().queryForList("select rule_key, rule_value from rule_tree_node where tree_id = ? order by id", treeId)) {
            String k = (String) n.get("rule_key");
            nodes.add(Map.of("id", k, "type", k.toUpperCase()));
            if ("rule_lock".equals(k) && n.get("rule_value") != null) lockThreshold = Integer.parseInt((String) n.get("rule_value"));
        }
        List<Map<String, Object>> edges = new ArrayList<>();
        for (Map<String, Object> l : base.config().queryForList(
                "select rule_node_from, rule_node_to, rule_limit_value from rule_tree_node_line where tree_id = ? order by id", treeId)) {
            edges.add(Map.of("from", l.get("rule_node_from"), "to", l.get("rule_node_to"), "when", l.get("rule_limit_value")));
        }
        String root = nodes.isEmpty() ? "rule_luck_award" : (String) nodes.get(0).get("id");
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
        long aid = Long.parseLong(activityId);
        LocalDateTime f = base.local(from);
        LocalDateTime t = base.local(to);
        Set<String> total = new HashSet<>();
        Set<String> bad = new HashSet<>();
        String definition;
        LocalDateTime stuckBefore = LocalDateTime.now(base.zone()).minusMinutes(props.awardTaskTimeoutMin());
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
                            bad.addAll(db.queryForList("select distinct user_id from user_award_record" + suffix
                                    + " where activity_id = ? and award_time >= ? and award_time < ? and award_state = 'create' and award_time < ?",
                                    String.class, aid, f, t, stuckBefore));
                        }
                    }
                }
            }
        }
        definition = switch (stage) {
            case "S2" -> "抽奖单已使用但没有中奖记录的用户";
            case "S6" -> "有中奖记录但没有发奖任务的用户";
            case "S7" -> "中奖超过 " + props.awardTaskTimeoutMin() + " 分钟仍未到账（中奖记录仍为 create）的用户";
            case "S1" -> "底座在同一事务里扣次数和写抽奖单，不会出现扣了次数没订单；固定为 0";
            default -> "该阶段在真实底座上没有逐用户的异常口径（S3/S4 无决策日志，S5 按奖品看库存，S8 与 S7 同事务）；固定为 0";
        };
        return ordered("dataAsOf", now(), "stage", stage, "totalUsers", total.size(), "anomalousUsers", bad.size(), "anomalyDefinition", definition);
    }

    private List<String> awardUsers(JdbcTemplate db, String suffix, long aid, LocalDateTime f, LocalDateTime t, String extra) {
        return db.queryForList("select distinct user_id from user_award_record" + suffix
                + " where activity_id = ? and award_time >= ? and award_time < ?" + extra, String.class, aid, f, t);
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
