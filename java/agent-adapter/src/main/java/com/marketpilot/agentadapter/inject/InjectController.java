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
}
