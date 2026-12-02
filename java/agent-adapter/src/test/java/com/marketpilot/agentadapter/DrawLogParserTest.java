package com.marketpilot.agentadapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.marketpilot.agentadapter.decision.DrawLogParser;
import com.marketpilot.agentadapter.decision.DrawLogParser.Decision;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

// 日志行取自本机底座的真实输出（用户名换成测试用户）
class DrawLogParserTest {
    private static List<Decision> feed(String... lines) {
        DrawLogParser p = new DrawLogParser();
        List<Decision> out = new ArrayList<>();
        for (String l : lines) {
            Decision d = p.feed(l);
            if (d != null) out.add(d);
        }
        return out;
    }

    private static String line(String time, String thread, String logger, String msg) {
        return String.format("26-12-02.%s [%-16s] INFO  %-22s - %s", time, thread, logger, msg);
    }

    @Test
    void stockDeductedNormalAward() {
        List<Decision> ds = feed(
                line("14:05:55.800", "http-nio-8098-exec-50", "RaffleActivityController", "活动抽奖，创建订单 userId:u1 activityId:100301 orderId:962247162460"),
                line("14:05:55.800", "http-nio-8098-exec-50", "AbstractRaffleStrategy", "抽奖策略计算 userId:u1 strategyId:100006"),
                line("14:05:55.803", "http-nio-8098-exec-50", "AbstractRaffleStrategy", "抽奖策略计算-责任链 u1 100006 103 rule_default"),
                line("14:05:55.803", "http-nio-8098-exec-50", "DefaultRaffleStrategy", "抽奖策略-规则树 userId:u1 strategyId:100006 awardId:103"),
                line("14:05:55.804", "http-nio-8098-exec-50", "DecisionTreeEngine", "决策树引擎【规则树-兜底奖励】treeId:tree_luck_award node:rule_stock code:0001"),
                line("14:05:55.804", "http-nio-8098-exec-50", "AbstractRaffleStrategy", "抽奖策略计算-规则树 u1 100006 103 null"));
        assertEquals(1, ds.size());
        Decision d = ds.get(0);
        assertEquals("962247162460", d.orderId());
        assertEquals("DEFAULT", d.chainNode());
        assertFalse(d.takeover());
        assertEquals(103, d.candidateAwardId());
        assertEquals(103, d.awardId());
        assertEquals("tree_luck_award", d.treeId());
        assertTrue(d.stockDeducted());
        assertFalse(d.fallback());
        assertEquals("rule_stock:0001", d.pathText());
    }

    @Test
    void reasonsForFallback() {
        String t = "http-nio-8098-exec-1";
        List<Decision> ds = feed(
                // 库存不足 → 兜底
                line("10:00:00.000", t, "RaffleActivityController", "活动抽奖，创建订单 userId:u1 activityId:100301 orderId:1"),
                line("10:00:00.001", t, "AbstractRaffleStrategy", "抽奖策略计算-责任链 u1 100006 101 rule_default"),
                line("10:00:00.002", t, "DefaultRaffleStrategy", "抽奖策略-规则树 userId:u1 strategyId:100006 awardId:101"),
                line("10:00:00.003", t, "DecisionTreeEngine", "决策树引擎【规则树-兜底奖励】treeId:tree_luck_award node:rule_stock code:0000"),
                line("10:00:00.004", t, "DecisionTreeEngine", "决策树引擎【规则树-兜底奖励】treeId:tree_luck_award node:rule_luck_award code:0001"),
                line("10:00:00.005", t, "AbstractRaffleStrategy", "抽奖策略计算-规则树 u1 100006 101 1,100"),
                // 次数锁拦截 → 兜底
                line("10:00:01.000", t, "RaffleActivityController", "活动抽奖，创建订单 userId:u1 activityId:100301 orderId:2"),
                line("10:00:01.001", t, "AbstractRaffleStrategy", "抽奖策略计算-责任链 u1 100006 107 rule_default"),
                line("10:00:01.002", t, "DefaultRaffleStrategy", "抽奖策略-规则树 userId:u1 strategyId:100006 awardId:107"),
                line("10:00:01.003", t, "DecisionTreeEngine", "决策树引擎【规则树】treeId:tree_lock_1 node:rule_lock code:0001"),
                line("10:00:01.004", t, "DecisionTreeEngine", "决策树引擎【规则树】treeId:tree_lock_1 node:rule_luck_award code:0001"),
                line("10:00:01.005", t, "AbstractRaffleStrategy", "抽奖策略计算-规则树 u1 100006 101 1,100"),
                // 解锁后直接连到兜底（tree_lock_3 的种子缺陷）→ 没有可解释原因
                line("10:00:02.000", t, "RaffleActivityController", "活动抽奖，创建订单 userId:u1 activityId:100301 orderId:3"),
                line("10:00:02.001", t, "AbstractRaffleStrategy", "抽奖策略计算-责任链 u1 100006 105 rule_default"),
                line("10:00:02.002", t, "DefaultRaffleStrategy", "抽奖策略-规则树 userId:u1 strategyId:100006 awardId:105"),
                line("10:00:02.003", t, "DecisionTreeEngine", "决策树引擎【规则树】treeId:tree_lock_3 node:rule_lock code:0000"),
                line("10:00:02.004", t, "DecisionTreeEngine", "决策树引擎【规则树】treeId:tree_lock_3 node:rule_luck_award code:0001"),
                line("10:00:02.005", t, "AbstractRaffleStrategy", "抽奖策略计算-规则树 u1 100006 101 1,100"));
        assertEquals(3, ds.size());
        assertEquals("STOCK_EMPTY", ds.get(0).fallbackReason());
        assertTrue(ds.get(0).stockFailed());
        assertEquals("QUOTA_LOCK", ds.get(1).fallbackReason());
        assertTrue(ds.get(2).fallback());
        assertNull(ds.get(2).fallbackReason());
        assertEquals(105, ds.get(2).candidateAwardId());
        assertEquals(101, ds.get(2).awardId());
    }

    @Test
    void chainTakeoverSkipsTreeAndThreadsAreSeparate() {
        List<Decision> ds = feed(
                line("10:00:00.000", "exec-1", "RaffleActivityController", "活动抽奖，创建订单 userId:u1 activityId:100301 orderId:1"),
                line("10:00:00.000", "exec-2", "RaffleActivityController", "活动抽奖，创建订单 userId:u2 activityId:100301 orderId:2"),
                line("10:00:00.001", "exec-1", "AbstractRaffleStrategy", "抽奖策略计算-责任链 u1 100006 101 rule_blacklist"),
                line("10:00:00.002", "exec-2", "AbstractRaffleStrategy", "抽奖策略计算-责任链 u2 100006 102 rule_weight"),
                "java.lang.IllegalStateException: 多行异常堆栈不影响解析",
                "\tat cn.bugstack.Foo.bar(Foo.java:1)");
        assertEquals(2, ds.size());
        assertEquals("BLACKLIST", ds.get(0).chainNode());
        assertTrue(ds.get(0).takeover());
        assertEquals(101, ds.get(0).awardId());
        assertEquals("WEIGHT", ds.get(1).chainNode());
        assertEquals(102, ds.get(1).awardId());
        assertTrue(ds.get(1).path().isEmpty());
    }
}
