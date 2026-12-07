package com.marketpilot.agentadapter.stream;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

// 实时指标流水线要的活动画像（plan-phase2.md M13；design §实时行为流水线 算什么、§研判与处置 3）：
// 活动开始时间（决定开场 10 秒窗口还是 1 分钟窗口）、每个奖品的总库存、成本区间、是否高价值。
// 成本和高价值底座表里没有：Copilot 建的活动取 agent_strategy_config.award_extras，其余取 agent_award_profile 的默认值，都没有就按 0 和非高价值
@RestController
public class ActivityProfileController {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final BaseDb base;
    private final OwnDb own;

    public ActivityProfileController(BaseDb base, OwnDb own) {
        this.base = base;
        this.own = own;
    }

    @GetMapping("/agent/v1/stream/activity-profile/{activityId}")
    public Map<String, Object> profile(@PathVariable long activityId) {
        List<Map<String, Object>> act = base.config().queryForList(
                "select strategy_id, begin_date_time, end_date_time, state from raffle_activity where activity_id = ?", activityId);
        if (act.isEmpty()) throw ApiException.notFound("底座里没有活动 " + activityId);
        long strategyId = ((Number) act.get(0).get("strategy_id")).longValue();

        // 默认值：按奖品
        Map<Integer, Map<String, Object>> defaults = new HashMap<>();
        for (Map<String, Object> r : own.jdbc().queryForList("select award_id, cost_min_fen, cost_max_fen, high_value from agent_award_profile")) {
            defaults.put(((Number) r.get("award_id")).intValue(), r);
        }
        // Copilot 建的活动：按活动
        JsonNode extras = null;
        List<String> ex = own.jdbc().queryForList("select cast(award_extras as char) from agent_strategy_config where activity_id = ?", String.class, activityId);
        if (!ex.isEmpty()) {
            try {
                extras = JSON.readTree(ex.get(0));
            } catch (Exception e) {
                throw new IllegalStateException("award_extras 不是合法 JSON：活动 " + activityId, e);
            }
        }

        List<Map<String, Object>> awards = new ArrayList<>();
        for (Map<String, Object> a : base.config().queryForList(
                "select award_id, award_title, award_count, award_rate from strategy_award where strategy_id = ? order by sort", strategyId)) {
            int awardId = ((Number) a.get("award_id")).intValue();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("awardId", awardId);
            m.put("title", a.get("award_title"));
            m.put("totalStock", ((Number) a.get("award_count")).longValue());
            m.put("rate", ((Number) a.get("award_rate")).doubleValue());
            JsonNode e = extras == null ? null : extras.get(String.valueOf(awardId));
            Map<String, Object> d = defaults.get(awardId);
            if (e != null) {
                m.put("costMinFen", e.path("costFen").path("minFen").asInt());
                m.put("costMaxFen", e.path("costFen").path("maxFen").asInt());
                m.put("highValue", e.path("highValue").asBoolean());
                m.put("source", "COPILOT");
            } else if (d != null) {
                m.put("costMinFen", ((Number) d.get("cost_min_fen")).intValue());
                m.put("costMaxFen", ((Number) d.get("cost_max_fen")).intValue());
                m.put("highValue", ((Number) d.get("high_value")).intValue() == 1);
                m.put("source", "DEFAULT");
            } else {
                m.put("costMinFen", 0);
                m.put("costMaxFen", 0);
                m.put("highValue", false);
                m.put("source", "NONE");
            }
            awards.add(m);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("activityId", String.valueOf(activityId));
        out.put("strategyId", String.valueOf(strategyId));
        out.put("beginAt", base.iso(ldt(act.get(0).get("begin_date_time"))));
        out.put("endAt", base.iso(ldt(act.get(0).get("end_date_time"))));
        out.put("state", act.get(0).get("state"));
        out.put("awards", awards);
        return out;
    }

    // JDBC 驱动版本不同，DATETIME 可能是 Timestamp 也可能是 LocalDateTime
    private static LocalDateTime ldt(Object v) {
        if (v instanceof java.sql.Timestamp t) return t.toLocalDateTime();
        return (LocalDateTime) v;
    }
}
