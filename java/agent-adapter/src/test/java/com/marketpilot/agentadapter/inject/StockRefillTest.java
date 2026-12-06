package com.marketpilot.agentadapter.inject;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import org.junit.jupiter.api.Test;

class StockRefillTest {
    @Test
    void 被抽少了或者数据库落后时才补() {
        // 演练抽光：Redis 0，数据库因为回写队列积压还剩 21
        assertTrue(InjectService.needsRefill(0, 21, 100));
        // Redis 满了但数据库落后（只有回写积压）
        assertTrue(InjectService.needsRefill(100, 90, 100));
        // 两边都是满的，不动
        assertFalse(InjectService.needsRefill(100, 100, 100));
    }

    @Test
    void 位锁覆盖0到配置数量减1并按批次切分() {
        List<List<String>> chunks = InjectService.lockKeyChunks("k", 5, 2);
        assertEquals(List.of(List.of("k_0", "k_1"), List.of("k_2", "k_3"), List.of("k_4")), chunks);
        assertEquals(5, InjectService.lockKeyChunks("k", 10000, 2000).size());
    }
}
