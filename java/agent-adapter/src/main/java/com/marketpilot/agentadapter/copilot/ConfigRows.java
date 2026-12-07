package com.marketpilot.agentadapter.copilot;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

// 活动配置行（plan-phase2.md M11）：和 TS 的 BaseConfigRows（adapter-big-market/src/copilot/config-rows.ts）同一个形状。
// 这里只放纯函数：列白名单、行 ↔ JSON、内容哈希、完整性检查、读 Redis 查找表的格子数，单测直接测
public final class ConfigRows {
    private static final ObjectMapper JSON = new ObjectMapper().configure(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS, true);
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private ConfigRows() {}

    // 每张表写哪些列：只有这些列能出现在 INSERT 里（列名来自这里，不来自请求，避免拼 SQL 注入）
    public static final Map<String, Table> TABLES = new LinkedHashMap<>();

    public record Table(String name, List<String> columns, boolean single) {}

    static {
        TABLES.put("raffleActivity", new Table("raffle_activity",
                List.of("activity_id", "activity_name", "activity_desc", "begin_date_time", "end_date_time", "strategy_id", "state"), true));
        TABLES.put("raffleActivityCount", new Table("raffle_activity_count",
                List.of("activity_count_id", "total_count", "day_count", "month_count"), false));
        TABLES.put("raffleActivitySku", new Table("raffle_activity_sku",
                List.of("sku", "activity_id", "activity_count_id", "stock_count", "stock_count_surplus", "product_amount"), false));
        TABLES.put("strategy", new Table("strategy", List.of("strategy_id", "strategy_desc", "rule_models"), true));
        TABLES.put("strategyAward", new Table("strategy_award",
                List.of("strategy_id", "award_id", "award_title", "award_subtitle", "award_count", "award_count_surplus", "award_rate", "rule_models", "sort"), false));
        TABLES.put("strategyRule", new Table("strategy_rule",
                List.of("strategy_id", "award_id", "rule_type", "rule_model", "rule_value", "rule_desc"), false));
        TABLES.put("ruleTree", new Table("rule_tree", List.of("tree_id", "tree_name", "tree_desc", "tree_node_rule_key"), false));
        TABLES.put("ruleTreeNode", new Table("rule_tree_node", List.of("tree_id", "rule_key", "rule_desc", "rule_value"), false));
        TABLES.put("ruleTreeNodeLine", new Table("rule_tree_node_line",
                List.of("tree_id", "rule_node_from", "rule_node_to", "rule_limit_type", "rule_limit_value"), false));
    }

    // 随抽奖变化的列：不进内容哈希，否则每抽一次"版本号"就变
    private static final Set<String> VOLATILE = Set.of("award_count_surplus", "stock_count_surplus");

    // 数据库读出的一行 → 和 TS 一致的 JSON 值：时间按墙上时间字符串，小数按列精度的字符串
    public static Map<String, Object> normalize(Map<String, Object> row, List<String> columns) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (String c : columns) {
            Object v = row.get(c);
            if (v instanceof Timestamp t) v = t.toLocalDateTime().format(DT);
            else if (v instanceof LocalDateTime t) v = t.format(DT);
            else if (v instanceof BigDecimal d) v = d.toPlainString();
            // tinyint(1) 会被 JDBC 读成布尔值（strategy_rule.rule_type），按数字输出
            else if (v instanceof Boolean b) v = b ? 1L : 0L;
            else if (v instanceof Number n) v = n.longValue();
            out.put(c, v);
        }
        return out;
    }

    // 单个时间值 → 墙上时间字符串（agent 自己的表，东八区）
    public static String wallTime(Object v) {
        if (v instanceof Timestamp t) return t.toLocalDateTime().format(DT);
        if (v instanceof LocalDateTime t) return t.format(DT);
        return v == null ? null : String.valueOf(v);
    }

    // 内容哈希：去掉剩余库存列，键排序后 SHA-256（plan-phase2.md D3：当 expectedRevision 用）
    public static String hash(Map<String, Object> rows) {
        return sha256(canonical(strip(rows)));
    }

    @SuppressWarnings("unchecked")
    private static Object strip(Object v) {
        if (v instanceof Map<?, ?> m) {
            Map<String, Object> out = new TreeMap<>();
            ((Map<String, Object>) m).forEach((k, x) -> {
                if (!VOLATILE.contains(k)) out.put(k, strip(x));
            });
            return out;
        }
        if (v instanceof List<?> l) {
            List<Object> out = new ArrayList<>();
            for (Object x : l) out.add(strip(x));
            return out;
        }
        return v;
    }

    public static String canonical(Object v) {
        try {
            return JSON.writeValueAsString(v);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public static String sha256(String s) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    // 提交上来的配置行的完整性检查。业务校验（V1–V7）在 Agent 侧已经做过，这里只守住"写进底座不会把别的活动弄乱"
    public static List<String> integrityProblems(JsonNode rows) {
        List<String> p = new ArrayList<>();
        for (Map.Entry<String, Table> e : TABLES.entrySet()) {
            JsonNode n = rows.path(e.getKey());
            // 策略规则可以没有（不配黑名单和权重），只有一个节点的规则树没有连线；其余每张表至少一行
            boolean mayBeEmpty = e.getKey().equals("strategyRule") || e.getKey().equals("ruleTreeNodeLine");
            boolean ok = e.getValue().single() ? n.isObject() : n.isArray() && (mayBeEmpty || !n.isEmpty());
            if (!ok) p.add("缺少 " + e.getKey());
        }
        if (!p.isEmpty()) return p;
        long activityId = rows.path("raffleActivity").path("activity_id").asLong();
        long strategyId = rows.path("strategy").path("strategy_id").asLong();
        if (activityId <= 0 || strategyId <= 0) p.add("活动号或策略号不合法");
        if (rows.path("raffleActivity").path("strategy_id").asLong() != strategyId) p.add("活动和策略对不上");
        if (!"open".equals(rows.path("raffleActivity").path("state").asText())) p.add("新活动的状态必须是 open");
        String begin = rows.path("raffleActivity").path("begin_date_time").asText();
        String end = rows.path("raffleActivity").path("end_date_time").asText();
        if (!begin.matches("\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}") || !end.matches("\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}") || begin.compareTo(end) >= 0) {
            p.add("活动时间不合法");
        }
        Set<Long> countIds = new HashSet<>();
        for (JsonNode c : rows.path("raffleActivityCount")) countIds.add(c.path("activity_count_id").asLong());
        for (JsonNode s : rows.path("raffleActivitySku")) {
            if (s.path("activity_id").asLong() != activityId) p.add("sku " + s.path("sku").asText() + " 不属于这个活动");
            if (!countIds.contains(s.path("activity_count_id").asLong())) p.add("sku " + s.path("sku").asText() + " 的次数配置不存在");
        }
        String prefix = "s" + strategyId + "_";
        Set<String> trees = new HashSet<>();
        for (JsonNode t : rows.path("ruleTree")) {
            String id = t.path("tree_id").asText();
            if (!id.startsWith(prefix)) p.add("规则树 " + id + " 没有本策略的前缀 " + prefix);
            trees.add(id);
        }
        for (String k : List.of("ruleTreeNode", "ruleTreeNodeLine")) {
            for (JsonNode n : rows.path(k)) if (!trees.contains(n.path("tree_id").asText())) p.add(k + " 引用了不在本次提交里的规则树 " + n.path("tree_id").asText());
        }
        BigDecimal sum = BigDecimal.ZERO;
        for (JsonNode a : rows.path("strategyAward")) {
            if (a.path("strategy_id").asLong() != strategyId) p.add("奖品 " + a.path("award_id").asText() + " 不属于这个策略");
            if (!trees.contains(a.path("rule_models").asText())) p.add("奖品 " + a.path("award_id").asText() + " 的规则树不在本次提交里");
            sum = sum.add(new BigDecimal(a.path("award_rate").asText("0")));
        }
        if (sum.compareTo(BigDecimal.ONE) != 0) p.add("概率之和是 " + sum.toPlainString() + "，不等于 1");
        for (JsonNode r : rows.path("strategyRule")) {
            if (r.path("strategy_id").asLong() != strategyId) p.add("规则不属于这个策略");
            if (!Set.of("rule_blacklist", "rule_weight").contains(r.path("rule_model").asText())) p.add("不支持的策略规则 " + r.path("rule_model").asText());
        }
        return p;
    }

    // 补库存时要删掉的库存位锁：底座每卖出一份，就用扣减后的剩余值 n 加一把锁 key_n；
    // 补 add 份以后，接下来会卖出的剩余值是 [remaining, remaining + add)，这些锁之前卖的时候已经加过，不删会全部卖失败
    public static List<String> lockKeysToClear(String stockKey, long remaining, long add) {
        List<String> keys = new ArrayList<>();
        for (long n = remaining; n < remaining + add; n++) keys.add(stockKey + "_" + n);
        return keys;
    }

    // 读回装配后的查找表：每个奖品占几格（plan-phase2.md M11 回读核对）
    // O(1) 表：字段是位置，值是奖品号；O(log n) 表：字段是 {"@class":...,"from":to}，值是奖品号
    public static Map<Integer, Long> cellsOf(Map<String, String> table, boolean ologn) {
        Map<Integer, Long> cells = new TreeMap<>();
        for (Map.Entry<String, String> e : table.entrySet()) {
            int award = Integer.parseInt(e.getValue().trim());
            long n = 1;
            if (ologn) {
                n = 0;
                try {
                    var it = JSON.readTree(e.getKey()).fields();
                    while (it.hasNext()) {
                        var f = it.next();
                        if (f.getKey().startsWith("@")) continue;
                        n += f.getValue().asLong() - Long.parseLong(f.getKey()) + 1;
                    }
                } catch (Exception ex) {
                    throw new IllegalStateException("查找表字段格式不认识：" + e.getKey(), ex);
                }
            }
            cells.merge(award, n, Long::sum);
        }
        return cells;
    }
}
