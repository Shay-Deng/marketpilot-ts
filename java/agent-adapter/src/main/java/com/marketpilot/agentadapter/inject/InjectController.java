package com.marketpilot.agentadapter.inject;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

// 测试环境的故障注入入口；生产不打开（InjectService 里检查开关）
@RestController
public class InjectController {
    private final InjectService svc;

    public InjectController(InjectService svc) {
        this.svc = svc;
    }

    @PostMapping("/agent/v1/inject")
    public InjectService.Injected inject(@RequestBody JsonNode body) {
        return svc.inject(body.path("scenario").asText(), body.path("seed").asLong(System.currentTimeMillis()));
    }

    // 恢复注入改过的底座状态（Redis 库存、规则树连线）；下一次注入前也会自动恢复
    @PostMapping("/agent/v1/inject/reset")
    public java.util.Map<String, Object> reset() {
        return java.util.Map.of("restored", svc.reset());
    }
}
