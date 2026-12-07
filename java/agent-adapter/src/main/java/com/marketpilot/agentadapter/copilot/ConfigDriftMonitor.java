package com.marketpilot.agentadapter.copilot;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

// 配置漂移监控（design §运行中活动的变更分级"监控"；plan-phase2.md M11、D4）
// 每分钟对 Copilot 管理的活动做两件事：配置行的内容哈希和登记的一致；Redis 查找表每个奖品的格子数和登记的一致。
// 不一致说明有人绕过命令网关直接改了表或 Redis：写一条运维事件，/agent/v1/health 报出来
@Component
public class ConfigDriftMonitor {
    private static final Logger log = LoggerFactory.getLogger(ConfigDriftMonitor.class);
    private static final ObjectMapper JSON = new ObjectMapper();

    private final ConfigRepository repo;
    private final BaseDb base;

    public ConfigDriftMonitor(ConfigRepository repo, BaseDb base) {
        this.repo = repo;
        this.base = base;
    }

    @Scheduled(fixedDelay = 60_000, initialDelay = 30_000)
    public void check() {
        List<Map<String, Object>> active;
        try {
            active = repo.own().queryForList("select activity_id, strategy_id, config_hash, cast(table_cells as char) table_cells, drift from agent_strategy_config where state = 'ACTIVE'");
        } catch (Exception e) {
            // 表还没建（老环境没跑迁移）时不刷日志
            return;
        }
        for (Map<String, Object> m : active) {
            long activityId = ((Number) m.get("activity_id")).longValue();
            try {
                String drift = driftOf(activityId, ((Number) m.get("strategy_id")).longValue(), (String) m.get("config_hash"), (String) m.get("table_cells"));
                repo.own().update("update agent_strategy_config set drift = ?, checked_at = ? where activity_id = ?", drift, LocalDateTime.now(base.zone()), activityId);
                if (drift != null && !drift.equals(m.get("drift"))) {
                    log.warn("配置漂移 activity={} {}", activityId, drift);
                    repo.own().update("insert into agent_ops_event (event_id, activity_id, event_time, event_type, target, detail) values (?, ?, ?, 'CONFIG_DRIFT', ?, ?)",
                            "ev-" + UUID.randomUUID().toString().substring(0, 8), activityId, LocalDateTime.now(base.zone()), "activity:" + activityId,
                            drift.substring(0, Math.min(500, drift.length())));
                }
            } catch (Exception e) {
                log.warn("配置漂移检查失败 activity={}", activityId, e);
            }
        }
    }

    String driftOf(long activityId, long strategyId, String expectedHash, String expectedCells) throws Exception {
        List<String> diffs = new ArrayList<>();
        Map<String, Object> rows = repo.rowsOf(activityId);
        if (rows == null) return "底座里找不到活动配置";
        if (!ConfigRows.hash(rows).equals(expectedHash)) diffs.add("配置行和登记的版本不一致（有人绕过命令网关改了配置表）");
        if (expectedCells != null) {
            Map<String, Object> a = repo.assembly(strategyId);
            if (a == null) diffs.add("Redis 里没有查找表（装配丢了）");
            else if (!JSON.readTree(expectedCells).equals(JSON.valueToTree(a.get("cells")))) diffs.add("Redis 查找表的格子数和上线时不一致（有人直接改了概率表）");
        }
        return diffs.isEmpty() ? null : String.join("；", diffs);
    }
}
