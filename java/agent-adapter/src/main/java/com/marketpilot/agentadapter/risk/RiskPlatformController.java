package com.marketpilot.agentadapter.risk;

import com.fasterxml.jackson.databind.JsonNode;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// 从中台系统中读取风控结果（plan-phase2.md M12；design §风控中台接口与数据模型）。
// 风控中台、增长 / 渠道系统都是外部系统，这里是它们的 mock：读接口和真实中台同一套，换中台只换 TS 侧的适配器。
// 和其他 /agent/v1 接口一样要 X-Agent-Token
@RestController
public class RiskPlatformController {
    private static final Set<String> TYPES = Set.of("ACCOUNT", "DEVICE", "IP", "PHONE");
    private static final Set<String> SCENES = Set.of("MARKETING", "REGISTER", "LOGIN", "ALL");

    private final RiskPlatformRepository repo;
    private final AdapterProperties props;
    private final BaseDb base;

    public RiskPlatformController(RiskPlatformRepository repo, AdapterProperties props, BaseDb base) {
        this.repo = repo;
        this.props = props;
        this.base = base;
    }

    // 按变更序号增量拉取：新增、升降级、过期、撤销都是一条
    @GetMapping("/agent/v1/risk-platform/changes")
    public Map<String, Object> changes(@RequestParam(defaultValue = "0") long sinceSeq, @RequestParam(defaultValue = "500") int limit) {
        if (sinceSeq < 0) throw ApiException.invalid("sinceSeq 不能小于 0");
        return repo.changes(sinceSeq, limit);
    }

    // 单个主体在某个场景的完整画像
    @GetMapping("/agent/v1/risk-platform/profiles")
    public Map<String, Object> profile(@RequestParam String subjectType, @RequestParam String subjectValue, @RequestParam(defaultValue = "MARKETING") String scene) {
        if (!TYPES.contains(subjectType)) throw ApiException.invalid("subjectType 只能是 " + TYPES);
        if (!SCENES.contains(scene)) throw ApiException.invalid("scene 只能是 " + SCENES);
        Map<String, Object> p = repo.profile(subjectType, subjectValue, scene);
        if (p == null) throw ApiException.notFound("中台没有这个主体在 " + scene + " 场景的画像");
        return p;
    }

    // 一批账号的画像（研判取批次时用，plan-phase2.md M16）：一次最多 500 个，没有画像的不返回
    @PostMapping("/agent/v1/risk-platform/profiles/batch")
    public List<Map<String, Object>> profiles(@RequestBody JsonNode body) {
        String scene = body.path("scene").asText("MARKETING");
        if (!SCENES.contains(scene)) throw ApiException.invalid("scene 只能是 " + SCENES);
        List<String> ids = new ArrayList<>();
        body.path("subjectValues").forEach(n -> ids.add(n.asText()));
        if (ids.size() > 500) throw ApiException.invalid("一次最多查 500 个");
        List<Map<String, Object>> out = new ArrayList<>();
        for (String id : ids) {
            Map<String, Object> p = repo.profile("ACCOUNT", id, scene);
            if (p != null) out.add(p);
        }
        return out;
    }

    @GetMapping("/agent/v1/risk-platform/gangs/{gangId}")
    public Map<String, Object> gang(@PathVariable String gangId) {
        Map<String, Object> g = repo.gang(gangId);
        if (g == null) throw ApiException.notFound("中台没有团伙 " + gangId);
        return g;
    }

    // 拉新计划（增长 / 渠道系统）：计划时间窗和查询窗有交集即返回
    @GetMapping("/agent/v1/acquisition/plans")
    public List<Map<String, Object>> plans(@RequestParam(required = false) Long activityId, @RequestParam String from, @RequestParam String to) {
        LocalDateTime f = base.local(from);
        LocalDateTime t = base.local(to);
        if (!f.isBefore(t)) throw ApiException.invalid("from 必须早于 to");
        return repo.plans(activityId, f, t);
    }

    // 注册归因：一批账号一次查（最多 500 个），查不到的账号不返回
    @PostMapping("/agent/v1/acquisition/registrations")
    public List<Map<String, Object>> registrations(@RequestBody JsonNode body) {
        List<String> ids = new ArrayList<>();
        body.path("userIds").forEach(n -> ids.add(n.asText()));
        if (ids.isEmpty() || ids.size() > 500) throw ApiException.invalid("userIds 要 1～500 个");
        return repo.registrations(ids);
    }

    // ---------- mock 专用：模拟中台人工撤销 / 立即过期（只在测试环境的注入器打开时可用） ----------

    @PostMapping("/agent/v1/risk-platform/mock/{op}")
    public Map<String, Object> mockClose(@PathVariable String op, @RequestBody JsonNode body) {
        if (!props.inject().enabled()) throw ApiException.denied("只在测试环境可用（AGENT_INJECT_ENABLED=true）");
        String o = switch (op) {
            case "revoke" -> "REVOKE";
            case "expire" -> "EXPIRE";
            default -> throw ApiException.invalid("只支持 revoke / expire");
        };
        long seq = repo.close(body.path("subjectType").asText("ACCOUNT"), body.path("subjectValue").asText(), body.path("scene").asText("MARKETING"), o);
        if (seq < 0) throw ApiException.notFound("没有这个主体的有效画像");
        return Map.of("seq", seq, "op", o);
    }
}
