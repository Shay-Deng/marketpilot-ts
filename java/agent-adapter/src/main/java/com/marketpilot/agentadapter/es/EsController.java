package com.marketpilot.agentadapter.es;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// 运营查询接口（基于底座已有的 ES 索引）：抽奖单明细 + 活动抽奖结果统计。RCA 和运营页面都用
@RestController
@RequestMapping("/agent/v1/es")
public class EsController {
    private final EsClient es;

    public EsController(EsClient es) {
        this.es = es;
    }

    @GetMapping("/raffle-orders")
    public EsClient.OrderPage raffleOrders(
            @RequestParam(required = false) String userId,
            @RequestParam(required = false) String activityId,
            @RequestParam(required = false) String state,
            @RequestParam(required = false) String from,
            @RequestParam(required = false) String to,
            @RequestParam(defaultValue = "50") int size) throws Exception {
        if (userId == null && activityId == null) throw new IllegalArgumentException("userId 和 activityId 至少给一个");
        return es.userRaffleOrders(userId, activityId, state, from, to, size);
    }

    @GetMapping("/raffle-stats")
    public Map<String, Object> raffleStats(
            @RequestParam String activityId,
            @RequestParam String from,
            @RequestParam String to,
            @RequestParam(defaultValue = "1h") String interval) throws Exception {
        if (!interval.matches("\\d+[smhd]")) throw new IllegalArgumentException("interval 形如 10m、1h、1d");
        return es.raffleStats(activityId, from, to, interval);
    }
}
