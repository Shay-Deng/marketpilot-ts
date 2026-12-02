package com.marketpilot.agentadapter.command;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

// 命令网关：POST /agent/v1/commands 收 contracts 里的命令信封；GET /agent/v1/commands/{幂等键} 查状态
@RestController
@RequestMapping("/agent/v1/commands")
public class CommandController {
    private final CommandService svc;

    public CommandController(CommandService svc) {
        this.svc = svc;
    }

    @PostMapping
    public CommandService.Result execute(@RequestBody JsonNode body) {
        Map<String, String> payload = new LinkedHashMap<>();
        // 值统一转成字符串，和票据哈希的规范化方式一致
        body.path("payload").fields().forEachRemaining(e -> payload.put(e.getKey(), e.getValue().asText()));
        JsonNode a = body.path("actor");
        CommandService.Command c = new CommandService.Command(
                body.path("type").asText(),
                payload,
                body.path("idempotencyKey").asText(),
                body.hasNonNull("approvalTicket") ? body.path("approvalTicket").asText() : null,
                body.path("dryRun").asBoolean(false),
                new CommandService.Actor(a.path("userId").asText("-"), a.path("runId").asText("-"), a.path("stepId").asText("-")));
        return svc.execute(c);
    }

    @GetMapping("/{key}")
    public CommandService.Result status(@PathVariable String key) {
        return svc.status(key);
    }
}
