package com.marketpilot.agentadapter.read;

import com.fasterxml.jackson.databind.JsonNode;
import com.marketpilot.agentadapter.config.ApiException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

// 读端口：POST /agent/v1/read/{方法名}，请求体就是 contracts 里该方法的入参（JSON），返回该方法的出参
// MarketPilot 侧的 adapter-big-market 再用 zod 校验一遍出参
@RestController
@RequestMapping("/agent/v1/read")
public class ReadController {
    private final ReadService svc;

    public ReadController(ReadService svc) {
        this.svc = svc;
    }

    @PostMapping("/{method}")
    public Map<String, Object> read(@PathVariable String method, @RequestBody JsonNode q) {
        return switch (method) {
            case "getAccountQuota" -> svc.accountQuota(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getRaffleOrder" -> svc.raffleOrder(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getChainDecision" -> svc.chainDecision(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getTreeDecision" -> svc.treeDecision(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getStockSnapshot" -> svc.stockSnapshot(s(q, "activityId"), list(q, "awardIds"));
            case "getAwardRecord" -> svc.awardRecord(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getAwardTask" -> svc.awardTask(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getRewardLedger" -> svc.rewardLedger(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getActivityConfig" -> svc.activityConfig(s(q, "activityId"));
            case "getAssemblyStatus" -> svc.assemblyStatus(s(q, "activityId"));
            case "getRiskListMembership" -> svc.riskListMembership(s(q, "userId"), s(q, "activityId"));
            case "getAwardHold" -> svc.awardHold(s(q, "userId"), s(q, "activityId"), from(q), to(q));
            case "getStageStats" -> svc.stageStats(s(q, "activityId"), s(q, "stage"), from(q), to(q));
            case "getOpsEvents" -> svc.opsEvents(s(q, "activityId"), from(q), to(q));
            case "getDrawDistribution" -> svc.drawDistribution(s(q, "activityId"), from(q), to(q));
            default -> throw ApiException.invalid("未知的读方法 " + method);
        };
    }

    private static String s(JsonNode q, String f) {
        JsonNode v = q.path(f);
        if (v.isMissingNode() || v.isNull() || v.asText().isBlank()) throw ApiException.invalid("缺少参数 " + f);
        String text = v.asText();
        // 底座的活动 id 是数字
        if (f.equals("activityId") && !text.matches("\\d{1,18}")) throw ApiException.invalid("activityId 必须是数字");
        return text;
    }

    private static String from(JsonNode q) {
        return s(q.path("window"), "from");
    }

    private static String to(JsonNode q) {
        return s(q.path("window"), "to");
    }

    private static List<String> list(JsonNode q, String f) {
        List<String> out = new ArrayList<>();
        q.path(f).forEach(v -> out.add(v.asText()));
        return out;
    }
}
