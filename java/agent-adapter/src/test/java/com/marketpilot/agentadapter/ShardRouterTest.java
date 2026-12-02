package com.marketpilot.agentadapter;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.marketpilot.agentadapter.base.ShardRouter;
import org.junit.jupiter.api.Test;

class ShardRouterTest {
    // 底座实际落库位置对拍：mp_u001 在本机环境里写进了 big_market_02.user_award_record_002
    @Test
    void sameAsBaseDbRouter() {
        ShardRouter r = new ShardRouter(2, 4);
        assertEquals(new ShardRouter.Shard(2, 2), r.route("mp_u001"));
        ShardRouter.Shard s = r.route("xiaofuge");
        assertEquals(true, s.db() >= 1 && s.db() <= 2 && s.tb() >= 0 && s.tb() <= 3);
    }
}
