package com.marketpilot.agentadapter.command;

import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import org.junit.jupiter.api.Test;

// 补发的奖品类型限制：只放行底座发放幂等的类型（和底座补偿任务、积压的原消息同时到达也不会重复发）
class ReissuePolicyTest {
    private static final List<String> ALLOWED = List.of("user_credit_random");

    @Test
    void 随机积分可以补发() {
        assertNull(CommandService.reissueBlockReason("user_credit_random", ALLOWED));
    }

    @Test
    void 不回写状态的奖品类型拒绝自动补发() {
        String reason = CommandService.reissueBlockReason("openai_use_count", ALLOWED);
        assertNotNull(reason);
        assertTrue(reason.contains("不幂等"));
    }

    @Test
    void 找不到奖品配置时拒绝() {
        assertNotNull(CommandService.reissueBlockReason(null, ALLOWED));
    }

    @Test
    void 没配置白名单时一律拒绝() {
        assertNotNull(CommandService.reissueBlockReason("user_credit_random", null));
    }
}
