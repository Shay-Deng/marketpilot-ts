package com.marketpilot.agentadapter.degrade;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

// 一键降级的状态：GET /agent/v1/degrade。降级 / 恢复本身是命令（DEGRADE_ON / DEGRADE_OFF），走 POST /agent/v1/commands
@RestController
@RequestMapping("/agent/v1/degrade")
public class DegradeController {
    private final DegradeService svc;

    public DegradeController(DegradeService svc) {
        this.svc = svc;
    }

    @GetMapping
    public Map<String, Object> status() {
        return svc.status();
    }
}
