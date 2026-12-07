package com.marketpilot.agentadapter.copilot;

import com.marketpilot.agentadapter.config.ApiException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

// Copilot 的只读接口（plan-phase2.md M11）：奖品目录、下一个可用编号、Copilot 管理的活动及其配置行和装配结果。
// 和 /agent/v1/commands 一样要 X-Agent-Token
@RestController
@RequestMapping("/agent/v1/copilot")
public class CopilotController {
    private final ConfigRepository repo;

    public CopilotController(ConfigRepository repo) {
        this.repo = repo;
    }

    @GetMapping("/catalog")
    public List<Map<String, Object>> catalog() {
        return repo.catalog();
    }

    @GetMapping("/next-ids")
    public Map<String, Long> nextIds() {
        return repo.nextIds();
    }

    @GetMapping("/activities")
    public List<Map<String, Object>> activities() {
        return repo.managedList();
    }

    // 一个活动的当前配置：配置行、内容哈希（当 expectedConfigHash 用）、底座表里没有的奖品信息
    @GetMapping("/activities/{activityId}")
    public Map<String, Object> activity(@PathVariable long activityId) {
        Map<String, Object> rows = repo.rowsOf(activityId);
        if (rows == null) throw ApiException.notFound("底座里没有活动 " + activityId);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("activityId", activityId);
        m.put("rows", rows);
        m.put("configHash", ConfigRows.hash(rows));
        Map<String, Object> managed = repo.managed(activityId);
        m.put("managed", managed != null);
        if (managed != null) {
            m.put("state", managed.get("state"));
            m.put("awardExtras", managed.get("award_extras"));
            m.put("drift", managed.get("drift"));
        }
        return m;
    }

    // 装配后的查找表（对拍和回读用）：任何策略都能查，只读
    @GetMapping("/assembly/{strategyId}")
    public Map<String, Object> assembly(@PathVariable long strategyId) {
        Map<String, Object> a = repo.assembly(strategyId);
        if (a == null) throw ApiException.notFound("策略 " + strategyId + " 还没装配");
        return a;
    }
}
