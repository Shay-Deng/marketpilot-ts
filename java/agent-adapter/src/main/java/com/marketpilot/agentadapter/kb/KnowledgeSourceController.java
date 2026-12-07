package com.marketpilot.agentadapter.kb;

import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

// 知识库的原始数据（plan-phase2.md M14；design §知识检索 知识源与切分）：
//   活动规则：从底座配置表读出来，由 TS 侧按条款生成规则文本
//   配置字典：底座库的表注释、字段注释（一张表一段；分表合并成一张）
// 只读底座库；黑名单只给人数，不给账号
@RestController
public class KnowledgeSourceController {
    private final BaseDb base;
    private final OwnDb own;

    public KnowledgeSourceController(BaseDb base, OwnDb own) {
        this.base = base;
        this.own = own;
    }

    @GetMapping("/agent/v1/kb/activities")
    public Map<String, Object> activities() {
        List<String> ids = new ArrayList<>();
        for (Map<String, Object> r : base.config().queryForList("select activity_id from raffle_activity order by activity_id")) {
            ids.add(String.valueOf(((Number) r.get("activity_id")).longValue()));
        }
        return Map.of("activityIds", ids);
    }

    @GetMapping("/agent/v1/kb/activity-rules/{activityId}")
    public Map<String, Object> activityRules(@PathVariable long activityId) {
        List<Map<String, Object>> act = base.config().queryForList(
                "select activity_name, activity_desc, begin_date_time, end_date_time, strategy_id, state, update_time from raffle_activity where activity_id = ?",
                activityId);
        if (act.isEmpty()) throw ApiException.notFound("底座里没有活动 " + activityId);
        Map<String, Object> a = act.get(0);
        long strategyId = ((Number) a.get("strategy_id")).longValue();
        LocalDateTime updated = ldt(a.get("update_time"));

        // 参与方式：每个 sku 用多少积分兑换多少次抽奖
        List<Map<String, Object>> skus = new ArrayList<>();
        for (Map<String, Object> r : base.config().queryForList(
                "select s.sku, s.product_amount, c.total_count, c.day_count, c.month_count, s.update_time, c.update_time as c_update"
                        + " from raffle_activity_sku s join raffle_activity_count c on c.activity_count_id = s.activity_count_id"
                        + " where s.activity_id = ? order by s.product_amount desc, s.sku",
                activityId)) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("sku", String.valueOf(((Number) r.get("sku")).longValue()));
            m.put("productAmount", ((Number) r.get("product_amount")).doubleValue());
            m.put("totalCount", ((Number) r.get("total_count")).intValue());
            m.put("dayCount", ((Number) r.get("day_count")).intValue());
            m.put("monthCount", ((Number) r.get("month_count")).intValue());
            skus.add(m);
            updated = later(updated, ldt(r.get("update_time")), ldt(r.get("c_update")));
        }

        // 高价值标记：Copilot 建的活动和默认画像都看（和活动画像接口同一个口径，这里只要是否高价值）
        Set<Integer> highValue = new LinkedHashSet<>();
        for (Map<String, Object> r : own.jdbc().queryForList("select award_id from agent_award_profile where high_value = 1")) {
            highValue.add(((Number) r.get("award_id")).intValue());
        }

        List<Map<String, Object>> awards = new ArrayList<>();
        Set<String> trees = new LinkedHashSet<>();
        for (Map<String, Object> r : base.config().queryForList(
                "select award_id, award_title, award_subtitle, award_count, award_rate, rule_models, sort, update_time from strategy_award where strategy_id = ? order by sort, award_id",
                strategyId)) {
            int awardId = ((Number) r.get("award_id")).intValue();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("awardId", String.valueOf(awardId));
            m.put("title", r.get("award_title"));
            m.put("subtitle", r.get("award_subtitle"));
            m.put("count", ((Number) r.get("award_count")).longValue());
            m.put("rate", ((Number) r.get("award_rate")).doubleValue());
            m.put("tree", r.get("rule_models"));
            m.put("highValue", highValue.contains(awardId));
            awards.add(m);
            if (r.get("rule_models") != null) trees.add((String) r.get("rule_models"));
            updated = later(updated, ldt(r.get("update_time")));
        }

        // 策略级规则：权重、黑名单。黑名单只给人数
        List<Map<String, Object>> rules = new ArrayList<>();
        for (Map<String, Object> r : base.config().queryForList(
                "select rule_model, rule_value, rule_desc, update_time from strategy_rule where strategy_id = ? and award_id is null order by rule_model",
                strategyId)) {
            String model = (String) r.get("rule_model");
            String value = (String) r.get("rule_value");
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("ruleModel", model);
            if ("rule_blacklist".equals(model)) {
                String[] parts = value == null ? new String[0] : value.split(":", 2);
                m.put("value", parts.length > 0 ? parts[0] : "");
                m.put("members", parts.length > 1 && !parts[1].isBlank() ? parts[1].split(",").length : 0);
            } else {
                m.put("value", value);
            }
            m.put("desc", r.get("rule_desc"));
            rules.add(m);
            updated = later(updated, ldt(r.get("update_time")));
        }

        // 奖品引用到的规则树：次数锁阈值、兜底奖品、库存规则
        List<Map<String, Object>> treeNodes = new ArrayList<>();
        for (String tree : trees) {
            for (Map<String, Object> r : base.config().queryForList(
                    "select tree_id, rule_key, rule_value, rule_desc, update_time from rule_tree_node where tree_id = ? order by id", tree)) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("tree", r.get("tree_id"));
                m.put("ruleKey", r.get("rule_key"));
                m.put("value", r.get("rule_value"));
                m.put("desc", r.get("rule_desc"));
                treeNodes.add(m);
                updated = later(updated, ldt(r.get("update_time")));
            }
        }

        // 兜底奖品这类只出现在规则值里的奖品，名字从奖品表取
        Map<String, String> awardNames = new LinkedHashMap<>();
        for (Map<String, Object> r : base.config().queryForList("select award_id, award_desc from award order by award_id")) {
            awardNames.put(String.valueOf(((Number) r.get("award_id")).intValue()), (String) r.get("award_desc"));
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("activityId", String.valueOf(activityId));
        out.put("name", a.get("activity_name"));
        out.put("desc", a.get("activity_desc"));
        out.put("beginAt", base.iso(ldt(a.get("begin_date_time"))));
        out.put("endAt", base.iso(ldt(a.get("end_date_time"))));
        out.put("state", a.get("state"));
        out.put("strategyId", String.valueOf(strategyId));
        out.put("skus", skus);
        out.put("awards", awards);
        out.put("strategyRules", rules);
        out.put("treeNodes", treeNodes);
        out.put("awardNames", awardNames);
        out.put("configUpdatedAt", updated == null ? null : base.iso(updated));
        return out;
    }

    // 配置字典：底座三个库的表注释和字段注释。分表（_000～_003）和分库（_01、_02）合并成一张
    @GetMapping("/agent/v1/kb/schema")
    public Map<String, Object> schema() {
        Map<String, Map<String, Object>> tables = new LinkedHashMap<>();
        for (Map<String, Object> r : base.config().queryForList(
                "select table_schema, table_name, table_comment from information_schema.tables"
                        + " where table_schema in ('big_market', 'big_market_01') and table_type = 'BASE TABLE' order by table_schema, table_name")) {
            String schema = (String) r.get("table_schema");
            String name = (String) r.get("table_name");
            String logical = name.replaceAll("_\\d{3}$", "");
            if (tables.containsKey(logical)) continue;
            Map<String, Object> t = new LinkedHashMap<>();
            t.put("table", logical);
            t.put("sharded", !logical.equals(name) || !"big_market".equals(schema));
            t.put("database", "big_market".equals(schema) ? "big_market" : "big_market_01/02");
            t.put("comment", r.get("table_comment"));
            List<Map<String, Object>> cols = new ArrayList<>();
            for (Map<String, Object> c : base.config().queryForList(
                    "select column_name, column_type, column_comment, column_key from information_schema.columns where table_schema = ? and table_name = ? order by ordinal_position",
                    schema, name)) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("name", c.get("column_name"));
                m.put("type", c.get("column_type"));
                m.put("comment", c.get("column_comment"));
                m.put("key", c.get("column_key"));
                cols.add(m);
            }
            t.put("columns", cols);
            tables.put(logical, t);
        }
        return Map.of("tables", new ArrayList<>(tables.values()));
    }

    private static LocalDateTime later(LocalDateTime cur, LocalDateTime... others) {
        LocalDateTime best = cur;
        for (LocalDateTime o : others) {
            if (o != null && (best == null || o.isAfter(best))) best = o;
        }
        return best;
    }

    // JDBC 驱动版本不同，DATETIME 可能是 Timestamp 也可能是 LocalDateTime
    private static LocalDateTime ldt(Object v) {
        if (v == null) return null;
        if (v instanceof java.sql.Timestamp t) return t.toLocalDateTime();
        return (LocalDateTime) v;
    }
}
