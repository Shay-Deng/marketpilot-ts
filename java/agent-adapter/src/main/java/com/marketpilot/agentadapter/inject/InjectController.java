package com.marketpilot.agentadapter.inject;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

// 测试环境的故障注入入口；生产不打开（InjectService 里检查开关）
@RestController
public class InjectController {
    private final InjectService svc;
    private final WelcomeCreditService welcome;
    private final com.marketpilot.agentadapter.risk.RiskScenarioService risk;

    public InjectController(InjectService svc, WelcomeCreditService welcome, com.marketpilot.agentadapter.risk.RiskScenarioService risk) {
        this.svc = svc;
        this.welcome = welcome;
        this.risk = risk;
    }

    // 抽奖页新用户的体验积分（每个用户只发一次）
    @PostMapping("/agent/v1/demo/welcome-credit")
    public java.util.Map<String, Object> welcomeCredit(@RequestBody JsonNode body) {
        return welcome.grant(body.path("userId").asText(null));
    }

    // 名单处置验收：让这个用户真实抽一次，看是不是只拿到兜底奖（只在测试环境）
    @PostMapping("/agent/v1/demo/probe-draw")
    public java.util.Map<String, Object> probeDraw(@RequestBody JsonNode body) {
        return svc.probeDraw(body.path("userId").asText(null));
    }

    @PostMapping("/agent/v1/inject")
    public InjectService.Injected inject(@RequestBody JsonNode body) {
        String scenario = body.path("scenario").asText();
        long seed = body.path("seed").asLong(System.currentTimeMillis());
        // R1～R5 是风控研判的行为剧本（造账号、写中台画像、真实抽奖）；F1～F7 是链路故障
        if (scenario.startsWith("R")) return risk.inject(scenario, seed);
        return svc.inject(scenario, seed);
    }

    // 恢复注入改过的底座状态（Redis 库存、规则树连线）；下一次注入前也会自动恢复
    @PostMapping("/agent/v1/inject/reset")
    public java.util.Map<String, Object> reset() {
        return java.util.Map.of("restored", svc.reset());
    }
}
