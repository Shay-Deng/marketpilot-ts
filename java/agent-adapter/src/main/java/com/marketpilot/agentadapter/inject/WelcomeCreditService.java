package com.marketpilot.agentadapter.inject;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;
import java.util.zip.CRC32;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.stereotype.Service;

// 演示用的新用户体验积分（只在测试环境打开，和故障注入器共用开关）：
// 抽奖页的访客一进来就有积分可以兑换抽奖次数，不用先签到。
// 走底座自己的返利消息（send_rebate，rebateType=integral）入账，和签到送积分是同一条链路，不直接写底座的库表。
// 每个用户只发一次：业务单号固定为 <userId>_mp_welcome，底座按单号唯一索引去重；金额由用户 ID 算出，重复领取结果也一样
@Service
public class WelcomeCreditService {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Pattern USER_ID = Pattern.compile("^[A-Za-z0-9_]{3,32}$");
    private static final int MIN = 50;
    private static final int MAX = 100;

    private final AdapterProperties props;
    private final RabbitTemplate rabbit;

    public WelcomeCreditService(AdapterProperties props, RabbitTemplate rabbit) {
        this.props = props;
        this.rabbit = rabbit;
    }

    public Map<String, Object> grant(String userId) {
        if (!props.inject().enabled()) throw ApiException.denied("体验积分只在测试环境打开（AGENT_INJECT_ENABLED=true）");
        if (userId == null || !USER_ID.matcher(userId).matches()) throw ApiException.invalid("用户 ID 只能是 3-32 位字母、数字、下划线");
        int amount = amountFor(userId);
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("userId", userId);
        data.put("rebateDesc", "新用户体验积分");
        data.put("rebateType", "integral");
        data.put("rebateConfig", String.valueOf(amount));
        data.put("bizId", userId + "_mp_welcome");
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("id", String.valueOf(System.nanoTime() % 100_000_000_000L));
        msg.put("timestamp", System.currentTimeMillis());
        msg.put("data", data);
        try {
            rabbit.convertAndSend("", "send_rebate", JSON.writeValueAsString(msg));
        } catch (Exception e) {
            throw new IllegalStateException("发送体验积分消息失败：" + e.getMessage(), e);
        }
        return Map.of("userId", userId, "amount", amount);
    }

    // 50～100 之间，由用户 ID 决定
    static int amountFor(String userId) {
        CRC32 crc = new CRC32();
        crc.update(userId.getBytes(StandardCharsets.UTF_8));
        return MIN + (int) (crc.getValue() % (MAX - MIN + 1));
    }
}
