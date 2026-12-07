package com.marketpilot.agentadapter.risk;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Repository;

// 风控中台和增长 / 渠道系统的 mock（plan-phase2.md M12；design §风控中台接口与数据模型）。
// 库 mock_platform 扮演外部系统：读的一侧和真实中台同一套接口；写的一侧只有行为模拟器和过期任务用。
// 每次写画像都在同一个事务里追加一条变更流水（新增、升降级、过期、撤销都是一条），version 加一
@Repository
public class RiskPlatformRepository {
    static final String DB = "mock_platform.";
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final List<String> LEVELS = List.of("LOW", "MEDIUM", "MEDIUM_HIGH", "HIGH");

    private final OwnDb own;
    private final BaseDb base;

    public RiskPlatformRepository(OwnDb own, BaseDb base) {
        this.own = own;
        this.base = base;
    }

    // ---------- 读：从中台系统中读取风控结果 ----------

    // 按 seq 增量拉变更；返回的 nextSeq 是下次的 sinceSeq
    public Map<String, Object> changes(long sinceSeq, int limit) {
        int n = Math.max(1, Math.min(limit, 1000));
        List<Map<String, Object>> rows = own.jdbc().queryForList(
                "select seq, subject_type, subject_value, scene, op, risk_level, risk_labels, gang_id, status, expire_at, version, changed_at from "
                        + DB + "risk_change_log where seq > ? order by seq limit ?", sinceSeq, n);
        List<Map<String, Object>> out = new ArrayList<>();
        long next = sinceSeq;
        for (Map<String, Object> r : rows) {
            long seq = ((Number) r.get("seq")).longValue();
            next = Math.max(next, seq);
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("seq", seq);
            m.put("subjectType", r.get("subject_type"));
            m.put("subjectValue", r.get("subject_value"));
            m.put("scene", r.get("scene"));
            m.put("op", r.get("op"));
            m.put("riskLevel", r.get("risk_level"));
            m.put("riskLabels", list(r.get("risk_labels")));
            m.put("gangId", r.get("gang_id"));
            m.put("status", r.get("status"));
            m.put("expireAt", iso(r.get("expire_at")));
            m.put("version", ((Number) r.get("version")).intValue());
            m.put("changedAt", iso(r.get("changed_at")));
            out.add(m);
        }
        Long max = own.jdbc().queryForObject("select coalesce(max(seq), 0) from " + DB + "risk_change_log", Long.class);
        Map<String, Object> res = new LinkedHashMap<>();
        res.put("changes", out);
        res.put("nextSeq", next);
        res.put("latestSeq", max == null ? 0 : max);
        res.put("dataAsOf", base.iso(LocalDateTime.now(base.zone())));
        return res;
    }

    public Map<String, Object> profile(String subjectType, String subjectValue, String scene) {
        List<Map<String, Object>> rows = own.jdbc().queryForList(
                "select * from " + DB + "risk_profile where subject_type = ? and subject_value = ? and scene = ?", subjectType, subjectValue, scene);
        return rows.isEmpty() ? null : profileView(rows.get(0));
    }

    public Map<String, Object> gang(String gangId) {
        List<Map<String, Object>> rows = own.jdbc().queryForList("select * from " + DB + "risk_gang where gang_id = ?", gangId);
        if (rows.isEmpty()) return null;
        Map<String, Object> r = rows.get(0);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("gangId", r.get("gang_id"));
        m.put("mainLabels", list(r.get("main_labels")));
        m.put("size", r.get("size"));
        m.put("sharedDevices", r.get("shared_devices"));
        m.put("ipSegments", r.get("ip_segments"));
        m.put("addresses", r.get("addresses"));
        m.put("firstSeenAt", iso(r.get("first_seen_at")));
        m.put("lastActiveAt", iso(r.get("last_active_at")));
        m.put("status", r.get("status"));
        return m;
    }

    private Map<String, Object> profileView(Map<String, Object> r) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("subjectType", r.get("subject_type"));
        m.put("subjectValue", r.get("subject_value"));
        m.put("scene", r.get("scene"));
        m.put("riskScore", r.get("risk_score"));
        m.put("riskLevel", r.get("risk_level"));
        m.put("suggestion", r.get("suggestion"));
        m.put("riskLabels", list(r.get("risk_labels")));
        m.put("hitReasons", parse(r.get("hit_reasons")));
        m.put("gangId", r.get("gang_id"));
        m.put("gangSize", r.get("gang_size"));
        m.put("source", r.get("source"));
        m.put("strategyVersion", r.get("strategy_version"));
        m.put("firstHitAt", iso(r.get("first_hit_at")));
        m.put("lastHitAt", iso(r.get("last_hit_at")));
        m.put("expireAt", iso(r.get("expire_at")));
        m.put("status", r.get("status"));
        m.put("version", ((Number) r.get("version")).intValue());
        m.put("updatedAt", iso(r.get("updated_at")));
        return m;
    }

    // 拉新计划：按活动和时间窗查（计划时间窗和查询窗有交集即返回）
    public List<Map<String, Object>> plans(Long activityId, LocalDateTime from, LocalDateTime to) {
        List<Map<String, Object>> rows = own.jdbc().queryForList(
                "select * from " + DB + "acq_plan where (activity_id is null or ? is null or activity_id = ?) and window_start <= ? and window_end >= ? order by window_start",
                activityId, activityId, to, from);
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> r : rows) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("planId", r.get("plan_id"));
            m.put("channelCode", r.get("channel_code"));
            m.put("promoter", r.get("promoter"));
            m.put("region", r.get("region"));
            m.put("activityId", r.get("activity_id") == null ? null : String.valueOf(r.get("activity_id")));
            m.put("windowStart", iso(r.get("window_start")));
            m.put("windowEnd", iso(r.get("window_end")));
            m.put("expectedSize", r.get("expected_size"));
            m.put("owner", r.get("owner"));
            m.put("status", r.get("status"));
            out.add(m);
        }
        return out;
    }

    // 注册归因：一批账号一次查，最多 500 个
    public List<Map<String, Object>> registrations(List<String> userIds) {
        if (userIds.isEmpty()) return List.of();
        List<String> ids = userIds.subList(0, Math.min(500, userIds.size()));
        String marks = String.join(",", java.util.Collections.nCopies(ids.size(), "?"));
        List<Map<String, Object>> rows = own.jdbc().queryForList("select * from " + DB + "acq_registration where user_id in (" + marks + ")", ids.toArray());
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> r : rows) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("userId", r.get("user_id"));
            m.put("registeredAt", iso(r.get("registered_at")));
            m.put("channelCode", r.get("channel_code"));
            m.put("planId", r.get("plan_id"));
            m.put("promoter", r.get("promoter"));
            m.put("region", r.get("region"));
            m.put("deviceId", r.get("device_id"));
            m.put("deviceModel", r.get("device_model"));
            m.put("ipSegment", r.get("ip_segment"));
            m.put("phoneKind", r.get("phone_kind"));
            m.put("addressKey", r.get("address_key"));
            m.put("addressVariant", r.get("address_variant"));
            m.put("activeDays7d", r.get("active_days_7d"));
            out.add(m);
        }
        return out;
    }

    // ---------- 写（只有行为模拟器和过期任务用） ----------

    public record Profile(String subjectType, String subjectValue, String scene, int score, List<String> labels,
                          List<Map<String, Object>> hitReasons, String gangId, Integer gangSize, String source,
                          String strategyVersion, LocalDateTime firstHitAt, LocalDateTime expireAt) {}

    // 等级按分数段：LOW < 35 ≤ MEDIUM < 65 ≤ MEDIUM_HIGH < 85 ≤ HIGH
    public static String levelOf(int score) {
        return score >= 85 ? "HIGH" : score >= 65 ? "MEDIUM_HIGH" : score >= 35 ? "MEDIUM" : "LOW";
    }

    static String suggestionOf(String level) {
        return switch (level) {
            case "HIGH" -> "REJECT";
            case "MEDIUM_HIGH", "MEDIUM" -> "VERIFY";
            default -> "PASS";
        };
    }

    // 新增或更新画像（ACTIVE）；返回变更序号
    public long upsert(Profile p) {
        return own.tx().execute(s -> {
            LocalDateTime now = LocalDateTime.now(base.zone());
            String level = levelOf(p.score());
            List<Integer> v = own.jdbc().queryForList(
                    "select version from " + DB + "risk_profile where subject_type = ? and subject_value = ? and scene = ? for update", Integer.class,
                    p.subjectType(), p.subjectValue(), p.scene());
            int version = v.isEmpty() ? 1 : v.get(0) + 1;
            String labels = json(p.labels());
            if (v.isEmpty()) {
                own.jdbc().update("insert into " + DB + "risk_profile (subject_type, subject_value, scene, risk_score, risk_level, suggestion, risk_labels, hit_reasons, gang_id, gang_size, source, strategy_version, first_hit_at, last_hit_at, expire_at, status, version) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'ACTIVE', ?)",
                        p.subjectType(), p.subjectValue(), p.scene(), p.score(), level, suggestionOf(level), labels, json(p.hitReasons()), p.gangId(), p.gangSize(),
                        p.source(), p.strategyVersion(), ts(p.firstHitAt() == null ? now : p.firstHitAt()), ts(now), ts(p.expireAt()), version);
            } else {
                own.jdbc().update("update " + DB + "risk_profile set risk_score = ?, risk_level = ?, suggestion = ?, risk_labels = ?, hit_reasons = ?, gang_id = ?, gang_size = ?, source = ?, strategy_version = ?, last_hit_at = ?, expire_at = ?, status = 'ACTIVE', version = ? where subject_type = ? and subject_value = ? and scene = ?",
                        p.score(), level, suggestionOf(level), labels, json(p.hitReasons()), p.gangId(), p.gangSize(), p.source(), p.strategyVersion(), ts(now), ts(p.expireAt()), version,
                        p.subjectType(), p.subjectValue(), p.scene());
            }
            return log(p.subjectType(), p.subjectValue(), p.scene(), "UPSERT", level, labels, p.gangId(), "ACTIVE", p.expireAt(), version);
        });
    }

    // 撤销 / 过期：改状态、版本加一、记一条变更；不是 ACTIVE 的不动，返回 -1
    public long close(String subjectType, String subjectValue, String scene, String op) {
        String status = "REVOKE".equals(op) ? "REVOKED" : "EXPIRED";
        return own.tx().execute(s -> {
            List<Map<String, Object>> rows = own.jdbc().queryForList(
                    "select risk_level, risk_labels, gang_id, expire_at, version, status from " + DB + "risk_profile where subject_type = ? and subject_value = ? and scene = ? for update",
                    subjectType, subjectValue, scene);
            if (rows.isEmpty() || !"ACTIVE".equals(rows.get(0).get("status"))) return -1L;
            Map<String, Object> r = rows.get(0);
            int version = ((Number) r.get("version")).intValue() + 1;
            LocalDateTime expireAt = "EXPIRE".equals(op) ? LocalDateTime.now(base.zone()) : local(r.get("expire_at"));
            own.jdbc().update("update " + DB + "risk_profile set status = ?, version = ?, expire_at = ? where subject_type = ? and subject_value = ? and scene = ?",
                    status, version, ts(expireAt), subjectType, subjectValue, scene);
            return log(subjectType, subjectValue, scene, op, (String) r.get("risk_level"), String.valueOf(r.get("risk_labels")), (String) r.get("gang_id"), status, expireAt, version);
        });
    }

    // 到期的 ACTIVE 画像改成 EXPIRED，每条记一条变更；返回处理了几条
    public int expireDue(int limit) {
        List<Map<String, Object>> due = own.jdbc().queryForList(
                "select subject_type, subject_value, scene from " + DB + "risk_profile where status = 'ACTIVE' and expire_at is not null and expire_at <= ? limit ?",
                ts(LocalDateTime.now(base.zone())), limit);
        int n = 0;
        for (Map<String, Object> r : due) {
            if (close((String) r.get("subject_type"), (String) r.get("subject_value"), (String) r.get("scene"), "EXPIRE") > 0) n++;
        }
        return n;
    }

    private long log(String type, String value, String scene, String op, String level, String labels, String gangId, String status, LocalDateTime expireAt, int version) {
        own.jdbc().update("insert into " + DB + "risk_change_log (subject_type, subject_value, scene, op, risk_level, risk_labels, gang_id, status, expire_at, version) values (?,?,?,?,?,?,?,?,?,?)",
                type, value, scene, op, level, labels, gangId, status, ts(expireAt), version);
        Long seq = own.jdbc().queryForObject("select last_insert_id()", Long.class);
        return seq == null ? 0 : seq;
    }

    public void upsertGang(String gangId, List<String> labels, int size, int devices, int ipSegments, int addresses, LocalDateTime firstSeen) {
        LocalDateTime now = LocalDateTime.now(base.zone());
        own.jdbc().update("insert into " + DB + "risk_gang (gang_id, main_labels, size, shared_devices, ip_segments, addresses, first_seen_at, last_active_at, status) values (?,?,?,?,?,?,?,?, 'ACTIVE') "
                        + "on duplicate key update main_labels = values(main_labels), size = values(size), shared_devices = values(shared_devices), ip_segments = values(ip_segments), addresses = values(addresses), last_active_at = values(last_active_at), status = 'ACTIVE'",
                gangId, json(labels), size, devices, ipSegments, addresses, ts(firstSeen), ts(now));
    }

    public void insertPlan(String planId, String channelCode, String promoter, String region, Long activityId, LocalDateTime start, LocalDateTime end, int expected, String owner) {
        own.jdbc().update("insert into " + DB + "acq_plan (plan_id, channel_code, promoter, region, activity_id, window_start, window_end, expected_size, owner, status) values (?,?,?,?,?,?,?,?,?, 'ACTIVE')",
                planId, channelCode, promoter, region, activityId, ts(start), ts(end), expected, owner);
    }

    public record Registration(String userId, LocalDateTime registeredAt, String channelCode, String planId, String promoter, String region,
                               String deviceId, String deviceModel, String ipSegment, String phoneKind, String addressKey, int addressVariant, int activeDays7d) {}

    public void insertRegistration(Registration r) {
        own.jdbc().update("insert into " + DB + "acq_registration (user_id, registered_at, channel_code, plan_id, promoter, region, device_id, device_model, ip_segment, phone_kind, address_key, address_variant, active_days_7d) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                r.userId(), ts(r.registeredAt()), r.channelCode(), r.planId(), r.promoter(), r.region(), r.deviceId(), r.deviceModel(), r.ipSegment(), r.phoneKind(), r.addressKey(), r.addressVariant(), r.activeDays7d());
    }

    public long latestSeq() {
        Long max = own.jdbc().queryForObject("select coalesce(max(seq), 0) from " + DB + "risk_change_log", Long.class);
        return max == null ? 0 : max;
    }

    // ---------- 工具 ----------

    private String iso(Object v) {
        LocalDateTime t = local(v);
        return t == null ? null : base.iso(t);
    }

    private static LocalDateTime local(Object v) {
        if (v instanceof Timestamp t) return t.toLocalDateTime();
        if (v instanceof LocalDateTime t) return t;
        return null;
    }

    private static Timestamp ts(LocalDateTime t) {
        return t == null ? null : Timestamp.valueOf(t);
    }

    static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static Object parse(Object v) {
        if (v == null) return null;
        try {
            return JSON.readValue(String.valueOf(v), Object.class);
        } catch (Exception e) {
            return String.valueOf(v);
        }
    }

    private static List<String> list(Object v) {
        if (v == null) return List.of();
        try {
            return JSON.readValue(String.valueOf(v), new TypeReference<List<String>>() {});
        } catch (Exception e) {
            return List.of();
        }
    }
}
