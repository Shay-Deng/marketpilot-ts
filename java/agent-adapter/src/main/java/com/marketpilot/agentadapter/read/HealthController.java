package com.marketpilot.agentadapter.read;

import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.decision.DecisionLogIndexer;
import com.marketpilot.agentadapter.es.EsClient;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.amqp.core.QueueInformation;
import org.springframework.amqp.rabbit.core.RabbitAdmin;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

// 依赖体检：底座 MySQL、Redis、ES、发奖队列消费者、自己的库。MarketPilot 的就绪检查和演示页都用
@RestController
public class HealthController {
    private final BaseDb base;
    private final OwnDb own;
    private final StringRedisTemplate redis;
    private final EsClient es;
    private final RabbitAdmin rabbit;
    private final AdapterProperties props;
    private final DecisionLogIndexer decisions;

    public HealthController(BaseDb base, OwnDb own, StringRedisTemplate redis, EsClient es, RabbitAdmin rabbit, AdapterProperties props, DecisionLogIndexer decisions) {
        this.base = base;
        this.own = own;
        this.redis = redis;
        this.es = es;
        this.rabbit = rabbit;
        this.props = props;
        this.decisions = decisions;
    }

    @GetMapping("/agent/v1/health")
    public Map<String, Object> health() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("at", Instant.now().toString());
        m.put("baseMysql", ok(() -> base.config().queryForObject("select 1", Integer.class)));
        m.put("ownMysql", ok(() -> own.jdbc().queryForObject("select 1", Integer.class)));
        m.put("redis", ok(() -> redis.hasKey("health-check")));
        m.put("es", es.healthy());
        Object consumers;
        try {
            QueueInformation q = rabbit.getQueueInfo(props.base().sendAwardQueue());
            consumers = q == null ? 0 : q.getConsumerCount();
        } catch (Exception e) {
            consumers = "error: " + e.getMessage();
        }
        m.put("sendAwardConsumers", consumers);
        m.put("injectEnabled", props.inject().enabled());
        // 抽奖决策索引（底座日志跟踪）是否在工作
        m.put("decisionLog", decisions.status());
        // Copilot 管理的活动里配置漂移的个数（plan-phase2.md M11）；表不存在时为 null
        m.put("configDrift", count("select count(*) from agent_strategy_config where state = 'ACTIVE' and drift is not null"));
        return m;
    }

    private static boolean ok(Runnable r) {
        try {
            r.run();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private Integer count(String sql) {
        try {
            return own.jdbc().queryForObject(sql, Integer.class);
        } catch (Exception e) {
            return null;
        }
    }
}
