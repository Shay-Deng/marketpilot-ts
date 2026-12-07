package com.marketpilot.agentadapter.risk;

import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.ShardRouter;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.stream.ActivityProfileController;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// 风控研判读的批次数据（plan-phase2.md M16；design §研判 Agent 的内部流程 1–2）：只读
//   GET /agent/v1/risk/activity-draws  时间窗里在这个活动抽过奖的账号，按账号聚合（次数、高价值中奖、首末抽奖时间、连抽间隔）；
//                                      顺带高价值奖品的总库存和剩余库存（紧急程度用）
//   GET /agent/v1/risk/actions         本活动研判处置的记录（activity_risk_action），默认只看 ACTIVE
// 中奖记录（兜底奖也写）按用户分库分表，按活动查要遍历全部分片：只读账号、单次最多 2 万行、时间窗最长 24 小时
@RestController
public class RiskBatchController {
    static final int MAX_USERS = 2000;
    static final int MAX_ROWS = 20_000;

    private final BaseDb base;
    private final ActivityProfileController profiles;
    private final RiskActionCommandService actions;

    public RiskBatchController(BaseDb base, ActivityProfileController profiles, RiskActionCommandService actions) {
        this.base = base;
        this.profiles = profiles;
        this.actions = actions;
    }

    @GetMapping("/agent/v1/risk/activity-draws")
    public Map<String, Object> activityDraws(@RequestParam long activityId, @RequestParam String from, @RequestParam String to) {
        Instant f;
        Instant t;
        try {
            f = Instant.parse(from);
            t = Instant.parse(to);
        } catch (Exception e) {
            throw ApiException.invalid("from / to 要用 ISO 时间");
        }
        if (!t.isAfter(f) || Duration.between(f, t).compareTo(Duration.ofHours(24)) > 0) throw ApiException.invalid("时间窗要大于 0、最长 24 小时");

        Map<String, Object> profile = profiles.profile(activityId);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> awards = (List<Map<String, Object>>) profile.get("awards");
        Set<Integer> high = awards.stream().filter(a -> Boolean.TRUE.equals(a.get("highValue"))).map(a -> ((Number) a.get("awardId")).intValue()).collect(Collectors.toSet());
        long sid = ((Number) base.config().queryForObject("select strategy_id from raffle_activity where activity_id = ?", Long.class, activityId)).longValue();
        long total = 0;
        long remaining = 0;
        for (Map<String, Object> r : base.config().queryForList("select award_id, award_count, award_count_surplus from strategy_award where strategy_id = ?", sid)) {
            if (high.contains(((Number) r.get("award_id")).intValue())) {
                total += ((Number) r.get("award_count")).longValue();
                remaining += ((Number) r.get("award_count_surplus")).longValue();
            }
        }

        LocalDateTime lf = base.local(from);
        LocalDateTime lt = base.local(to);
        Map<String, List<long[]>> byUser = new HashMap<>();
        int rows = 0;
        ShardRouter router = base.router();
        for (int db = 1; db <= router.dbCount(); db++) {
            // 不用默认的 500 行上限：这里按活动聚合，单次最多 MAX_ROWS 行
            JdbcTemplate j = new JdbcTemplate(base.shard(db).getDataSource());
            for (int tb = 0; tb < router.tbCount(); tb++) {
                String table = "user_award_record_" + new ShardRouter.Shard(db, tb).tbSuffix();
                for (Map<String, Object> r : j.queryForList("select user_id, award_id, award_time from " + table
                        + " where activity_id = ? and award_time >= ? and award_time < ? order by award_time limit " + MAX_ROWS, activityId, lf, lt)) {
                    if (++rows > MAX_ROWS) break;
                    long at = toLocal(r.get("award_time")).atZone(base.zone()).toInstant().toEpochMilli();
                    int award = ((Number) r.get("award_id")).intValue();
                    byUser.computeIfAbsent(String.valueOf(r.get("user_id")), k -> new ArrayList<>()).add(new long[] {at, high.contains(award) ? 1 : 0});
                }
            }
        }
        List<Map<String, Object>> users = new ArrayList<>();
        for (Map.Entry<String, List<long[]>> e : byUser.entrySet()) {
            List<long[]> ds = e.getValue();
            ds.sort(Comparator.comparingLong(x -> x[0]));
            List<Long> gaps = new ArrayList<>();
            for (int i = 1; i < ds.size() && gaps.size() < 20; i++) gaps.add(ds.get(i)[0] - ds.get(i - 1)[0]);
            Map<String, Object> u = new LinkedHashMap<>();
            u.put("userId", e.getKey());
            u.put("draws", ds.size());
            u.put("highValueWins", ds.stream().mapToLong(x -> x[1]).sum());
            u.put("firstDrawAt", Instant.ofEpochMilli(ds.get(0)[0]).toString());
            u.put("lastDrawAt", Instant.ofEpochMilli(ds.get(ds.size() - 1)[0]).toString());
            u.put("gapsMs", gaps);
            users.add(u);
        }
        users.sort(Comparator.comparingInt((Map<String, Object> u) -> -((Number) u.get("draws")).intValue()).thenComparing(u -> String.valueOf(u.get("userId"))));
        boolean truncated = users.size() > MAX_USERS || rows > MAX_ROWS;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("activityId", String.valueOf(activityId));
        out.put("window", Map.of("from", f.toString(), "to", t.toString()));
        out.put("users", users.size() > MAX_USERS ? users.subList(0, MAX_USERS) : users);
        out.put("truncated", truncated);
        out.put("highValueAwards", high.stream().sorted().toList());
        out.put("highValueStock", Map.of("total", total, "remaining", remaining));
        out.put("dataAsOf", base.iso(LocalDateTime.now(base.zone())));
        return out;
    }

    @GetMapping("/agent/v1/risk/actions")
    public List<Map<String, Object>> actions(@RequestParam long activityId, @RequestParam(defaultValue = "true") boolean activeOnly) {
        return actions.records(activityId, activeOnly);
    }

    // 驱动可能返回 Timestamp 也可能返回 LocalDateTime（看连接参数和列类型），两种都接
    static LocalDateTime toLocal(Object v) {
        if (v instanceof LocalDateTime l) return l;
        if (v instanceof Timestamp t) return t.toLocalDateTime();
        throw new IllegalStateException("不认识的时间类型：" + (v == null ? "null" : v.getClass().getName()));
    }
}
