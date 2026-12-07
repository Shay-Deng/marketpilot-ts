package com.marketpilot.agentadapter.copilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

// Copilot 读写底座配置（plan-phase2.md M11）：读用只读账号，写用受限的配置账号（D1），记录写在自己的库
@Component
public class ConfigRepository {
    // 新活动的编号从这里往上分配，和底座种子数据（10 万段）分开
    static final long ID_FLOOR = 900_000L;
    // 底座 Constants.RedisKey
    static final String RATE_TABLE_KEY = "big_market_strategy_rate_table_key_";
    static final String RATE_RANGE_KEY = "big_market_strategy_rate_range_key_";
    static final String ALGORITHM_KEY = "strategy_armory_algorithm_key_";
    static final String ACTIVITY_KEY = "big_market_activity_key_";
    static final String STOCK_KEY = "strategy_award_count_key_";
    // 底座里有发放实现的奖品类型；openai_model 没有，抽中了发不出去
    static final List<String> DELIVERABLE = List.of("user_credit_random", "openai_use_count");

    private static final ObjectMapper JSON = new ObjectMapper();

    private final BaseDb base;
    private final OwnDb own;
    private final StringRedisTemplate redis;
    private final AdapterProperties props;
    private JdbcTemplate writer;
    private TransactionTemplate writerTx;

    public ConfigRepository(BaseDb base, OwnDb own, StringRedisTemplate redis, AdapterProperties props) {
        this.base = base;
        this.own = own;
        this.redis = redis;
        this.props = props;
    }

    // 受限配置账号的连接，第一次用到时才建（没配 Copilot 的环境不连）
    // 风险名单命令（risk.RiskActionCommandService）也用这个账号写黑名单规则（D1、D5）
    public synchronized JdbcTemplate writer() {
        if (writer == null) {
            HikariConfig c = new HikariConfig();
            c.setJdbcUrl(props.base().jdbcPrefix() + "/big_market?useSSL=false&allowPublicKeyRetrieval=true");
            c.setUsername(props.copilot().writeUser());
            c.setPassword(props.copilot().writePassword());
            c.setMaximumPoolSize(2);
            c.setPoolName("copilot-config");
            HikariDataSource ds = new HikariDataSource(c);
            writer = new JdbcTemplate(ds);
            writerTx = new TransactionTemplate(new DataSourceTransactionManager(ds));
        }
        return writer;
    }

    synchronized TransactionTemplate writerTx() {
        writer();
        return writerTx;
    }

    JdbcTemplate own() {
        return own.jdbc();
    }

    TransactionTemplate ownTx() {
        return own.tx();
    }

    StringRedisTemplate redis() {
        return redis;
    }

    String baseApiUrl() {
        return props.copilot().baseApiUrl();
    }

    // ---------- 读 ----------

    // 一个活动当前的全部配置行，形状和 TS 的 BaseConfigRows 一致；活动不存在返回 null
    public Map<String, Object> rowsOf(long activityId) {
        JdbcTemplate db = base.config();
        Map<String, ConfigRows.Table> t = ConfigRows.TABLES;
        List<Map<String, Object>> act = select(db, t.get("raffleActivity"), "activity_id = ?", activityId);
        if (act.isEmpty()) return null;
        long strategyId = ((Number) act.get(0).get("strategy_id")).longValue();
        List<Map<String, Object>> skus = select(db, t.get("raffleActivitySku"), "activity_id = ? order by sku", activityId);
        List<Long> countIds = skus.stream().map(s -> ((Number) s.get("activity_count_id")).longValue()).toList();
        List<Map<String, Object>> counts = countIds.isEmpty() ? List.of()
                : select(db, t.get("raffleActivityCount"), "activity_count_id in (" + placeholders(countIds.size()) + ") order by activity_count_id", countIds.toArray());
        List<Map<String, Object>> awards = select(db, t.get("strategyAward"), "strategy_id = ? order by sort, award_id", strategyId);
        List<String> treeIds = new ArrayList<>(awards.stream().map(a -> String.valueOf(a.get("rule_models"))).distinct().toList());
        // 没被奖品引用、但同属本策略的规则树（前缀 s{策略号}_）也要读出来
        for (String id : db.queryForList("select tree_id from rule_tree where tree_id like ? order by tree_id", String.class, "s" + strategyId + "\\_%")) {
            if (!treeIds.contains(id)) treeIds.add(id);
        }
        Object[] trees = treeIds.toArray();
        String in = placeholders(treeIds.size());
        Map<String, Object> rows = new LinkedHashMap<>();
        rows.put("raffleActivity", act.get(0));
        rows.put("raffleActivityCount", counts);
        rows.put("raffleActivitySku", skus);
        List<Map<String, Object>> st = select(db, t.get("strategy"), "strategy_id = ?", strategyId);
        rows.put("strategy", st.isEmpty() ? null : st.get(0));
        rows.put("strategyAward", awards);
        rows.put("strategyRule", select(db, t.get("strategyRule"), "strategy_id = ? order by id", strategyId));
        rows.put("ruleTree", treeIds.isEmpty() ? List.of() : select(db, t.get("ruleTree"), "tree_id in (" + in + ") order by id", trees));
        rows.put("ruleTreeNode", treeIds.isEmpty() ? List.of() : select(db, t.get("ruleTreeNode"), "tree_id in (" + in + ") order by id", trees));
        rows.put("ruleTreeNodeLine", treeIds.isEmpty() ? List.of() : select(db, t.get("ruleTreeNodeLine"), "tree_id in (" + in + ") order by id", trees));
        return rows;
    }

    private static List<Map<String, Object>> select(JdbcTemplate db, ConfigRows.Table t, String where, Object... args) {
        String cols = String.join(", ", t.columns());
        return db.queryForList("select " + cols + " from " + t.name() + " where " + where, args).stream()
                .map(r -> ConfigRows.normalize(r, t.columns()))
                .collect(Collectors.toList());
    }

    private static String placeholders(int n) {
        return String.join(",", java.util.Collections.nCopies(Math.max(1, n), "?"));
    }

    // 下一个可用的编号：各表现有最大值和 ID_FLOOR 取大再加 1
    public Map<String, Long> nextIds() {
        JdbcTemplate db = base.config();
        Map<String, Long> m = new LinkedHashMap<>();
        m.put("activityId", next(db, "select max(activity_id) from raffle_activity"));
        m.put("strategyId", next(db, "select max(strategy_id) from strategy"));
        m.put("sku", next(db, "select max(sku) from raffle_activity_sku"));
        m.put("activityCountId", next(db, "select max(activity_count_id) from raffle_activity_count"));
        return m;
    }

    private static long next(JdbcTemplate db, String sql) {
        Long max = db.queryForObject(sql, Long.class);
        return Math.max(max == null ? 0 : max, ID_FLOOR) + 1;
    }

    // 提交的编号是不是都还没被占用
    public List<String> idsTaken(JsonNode rows) {
        JdbcTemplate db = base.config();
        List<String> taken = new ArrayList<>();
        long a = rows.path("raffleActivity").path("activity_id").asLong();
        long s = rows.path("strategy").path("strategy_id").asLong();
        if (exists(db, "select count(*) from raffle_activity where activity_id = ?", a)) taken.add("活动 " + a);
        if (exists(db, "select count(*) from strategy where strategy_id = ?", s)) taken.add("策略 " + s);
        if (exists(db, "select count(*) from strategy_award where strategy_id = ?", s)) taken.add("策略 " + s + " 的奖品");
        for (JsonNode k : rows.path("raffleActivitySku")) {
            if (exists(db, "select count(*) from raffle_activity_sku where sku = ?", k.path("sku").asLong())) taken.add("sku " + k.path("sku").asText());
        }
        for (JsonNode c : rows.path("raffleActivityCount")) {
            if (exists(db, "select count(*) from raffle_activity_count where activity_count_id = ?", c.path("activity_count_id").asLong())) {
                taken.add("次数配置 " + c.path("activity_count_id").asText());
            }
        }
        for (JsonNode t : rows.path("ruleTree")) {
            if (exists(db, "select count(*) from rule_tree where tree_id = ?", t.path("tree_id").asText())) taken.add("规则树 " + t.path("tree_id").asText());
        }
        return taken;
    }

    // 提交里用到的奖品是否都在底座奖品目录里
    public List<Integer> unknownAwards(JsonNode rows) {
        List<Integer> unknown = new ArrayList<>();
        for (JsonNode a : rows.path("strategyAward")) {
            int id = a.path("award_id").asInt();
            if (!exists(base.config(), "select count(*) from award where award_id = ?", id)) unknown.add(id);
        }
        return unknown;
    }

    private static boolean exists(JdbcTemplate db, String sql, Object arg) {
        Integer n = db.queryForObject(sql, Integer.class, arg);
        return n != null && n > 0;
    }

    // 奖品目录：Copilot 只能从这里选奖品
    public List<Map<String, Object>> catalog() {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> r : base.config().queryForList("select award_id, award_key, award_config, award_desc from award order by award_id")) {
            String key = String.valueOf(r.get("award_key"));
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("awardId", ((Number) r.get("award_id")).intValue());
            m.put("awardKey", key);
            m.put("config", String.valueOf(r.get("award_config")));
            m.put("desc", String.valueOf(r.get("award_desc")));
            m.put("deliverable", DELIVERABLE.contains(key));
            m.put("randomCredit", "user_credit_random".equals(key));
            out.add(m);
        }
        return out;
    }

    // ---------- Copilot 管理的活动 ----------

    public Map<String, Object> managed(long activityId) {
        List<Map<String, Object>> r = own.jdbc().queryForList(
                "select activity_id, strategy_id, state, config_hash, cast(table_cells as char) table_cells, cast(award_extras as char) award_extras, "
                        + "created_by, run_id, drift, checked_at, create_time from agent_strategy_config where activity_id = ?", activityId);
        return r.isEmpty() ? null : r.get(0);
    }

    // 字段名按 TS 契约（ManagedActivity）给驼峰，时间给 ISO 字符串
    public List<Map<String, Object>> managedList() {
        List<Map<String, Object>> rows = own.jdbc().queryForList(
                "select activity_id, strategy_id, state, config_hash, drift, checked_at, created_by, run_id, create_time from agent_strategy_config order by activity_id desc limit 50");
        List<Map<String, Object>> out = new java.util.ArrayList<>();
        for (Map<String, Object> r : rows) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("activityId", ((Number) r.get("activity_id")).longValue());
            m.put("strategyId", ((Number) r.get("strategy_id")).longValue());
            m.put("state", String.valueOf(r.get("state")));
            m.put("configHash", String.valueOf(r.get("config_hash")));
            m.put("drift", r.get("drift") == null ? null : String.valueOf(r.get("drift")));
            m.put("checkedAt", r.get("checked_at") == null ? null : ConfigRows.wallTime(r.get("checked_at")));
            m.put("createdBy", String.valueOf(r.get("created_by")));
            m.put("runId", String.valueOf(r.get("run_id")));
            m.put("createdAt", ConfigRows.wallTime(r.get("create_time")));
            out.add(m);
        }
        return out;
    }

    // ---------- 装配后的查找表 ----------

    // 读 Redis 里某个策略的主查找表：范围值、算法、每个奖品的格子数；没装配返回 null
    public Map<String, Object> assembly(long strategyId) {
        String key = String.valueOf(strategyId);
        String range = redis.opsForValue().get(RATE_RANGE_KEY + key);
        if (range == null) return null;
        String algo = String.valueOf(redis.opsForValue().get(ALGORITHM_KEY + key)).replace("\"", "");
        boolean ologn = algo.toLowerCase().contains("ologn");
        Map<Object, Object> raw = redis.opsForHash().entries(RATE_TABLE_KEY + key);
        Map<String, String> table = new LinkedHashMap<>();
        raw.forEach((k, v) -> table.put(String.valueOf(k), String.valueOf(v)));
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("strategyId", strategyId);
        m.put("total", Long.parseLong(range.replace("\"", "").trim()));
        m.put("algorithm", ologn ? "OLOGN" : "O1");
        Map<String, Long> cells = new LinkedHashMap<>();
        ConfigRows.cellsOf(table, ologn).forEach((id, n) -> cells.put(String.valueOf(id), n));
        m.put("cells", cells);
        return m;
    }

    static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
