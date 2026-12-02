package com.marketpilot.agentadapter.command;

import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.amqp.core.QueueInformation;
import org.springframework.amqp.rabbit.core.RabbitAdmin;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

// 补发前的健康门禁（设计 §补发的前置条件）：发奖服务本身不健康时补发没有意义，只会再丢一次
//   ① 发奖队列至少有一个消费者在线
//   ② 最近 N 分钟新中奖的发奖成功率 ≥ 阈值（给 1 分钟到账时间；样本太少时只看 ①；只统计会回写到账状态的奖品类型）
@Component
public class HealthGate {
    private final BaseDb base;
    private final RabbitAdmin rabbit;
    private final AdapterProperties props;

    public HealthGate(BaseDb base, RabbitAdmin rabbit, AdapterProperties props) {
        this.base = base;
        this.rabbit = rabbit;
        this.props = props;
    }

    public record Result(boolean passed, String reason, Map<String, Object> detail) {}

    public Result check(String excludeOrderId) {
        QueueInformation q = rabbit.getQueueInfo(props.base().sendAwardQueue());
        int consumers = q == null ? 0 : q.getConsumerCount();
        if (consumers == 0) {
            return new Result(false, "发奖队列 " + props.base().sendAwardQueue() + " 没有在线消费者，补发会再次丢失", Map.of("consumers", consumers));
        }
        AdapterProperties.HealthGate g = props.healthGate();
        LocalDateTime now = LocalDateTime.now(base.zone());
        LocalDateTime from = now.minusMinutes(g.windowMin()).minusMinutes(1);
        LocalDateTime to = now.minusMinutes(1);
        List<Integer> awardIds = awardIdsOf(g.awardKeys());
        if (awardIds.isEmpty()) return new Result(true, "没有可统计的奖品类型，只检查了消费者在线", Map.of("consumers", consumers));
        String in = awardIds.stream().map(String::valueOf).collect(Collectors.joining(","));
        int total = 0;
        int ok = 0;
        for (int d = 1; d <= base.router().dbCount(); d++) {
            JdbcTemplate db = base.shard(d);
            for (int tb = 0; tb < base.router().tbCount(); tb++) {
                Map<String, Object> r = db.queryForMap("select count(*) n, coalesce(sum(award_state = 'completed'), 0) ok from user_award_record_"
                        + String.format("%03d", tb) + " where award_time >= ? and award_time < ? and order_id <> ? and award_id in (" + in + ")", from, to, excludeOrderId);
                total += ((Number) r.get("n")).intValue();
                ok += ((Number) r.get("ok")).intValue();
            }
        }
        Map<String, Object> detail = Map.of("consumers", consumers, "samples", total, "completed", ok, "windowMin", g.windowMin());
        if (total < g.minSamples()) return new Result(true, "最近 " + g.windowMin() + " 分钟样本不足（" + total + " 条），只检查了消费者在线", detail);
        double rate = (double) ok / total;
        if (rate < g.minSuccessRate()) {
            return new Result(false, String.format("最近 %d 分钟发奖成功率 %.1f%% 低于门槛 %.0f%%", g.windowMin(), rate * 100, g.minSuccessRate() * 100), detail);
        }
        return new Result(true, String.format("最近 %d 分钟发奖成功率 %.1f%%", g.windowMin(), rate * 100), detail);
    }

    private List<Integer> awardIdsOf(List<String> keys) {
        if (keys == null || keys.isEmpty()) return List.of();
        String marks = keys.stream().map(k -> "?").collect(Collectors.joining(","));
        return base.config().queryForList("select award_id from award where award_key in (" + marks + ")", Integer.class, keys.toArray());
    }
}
