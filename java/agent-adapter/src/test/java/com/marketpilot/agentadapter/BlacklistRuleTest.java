package com.marketpilot.agentadapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.marketpilot.agentadapter.risk.BlacklistRule;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

// 风险名单同时写进黑名单规则（plan-phase2.md D5）：加、减、保序、去重、容量
class BlacklistRuleTest {
    @Test
    void addKeepsOrderAndDedupes() {
        BlacklistRule.Parsed p = BlacklistRule.merge("101:user001,user002,user003", List.of("r1_x_g01", "user002", "r1_x_g02"), Set.of());
        assertEquals("101:user001,user002,user003,r1_x_g01,r1_x_g02", p.render());
    }

    @Test
    void removeOnlyTouchesGivenMembers() {
        BlacklistRule.Parsed p = BlacklistRule.merge("101:user001,user002,user003,r1_x_g01,mp_105qm", List.of(), Set.of("r1_x_g01"));
        assertEquals("101:user001,user002,user003,mp_105qm", p.render());
    }

    @Test
    void capacityFollowsColumnWidth() {
        List<String> many = new ArrayList<>();
        for (int i = 0; i < 14; i++) many.add(String.format("r3_abcdef_b%02d", i + 1));
        assertTrue(BlacklistRule.fits(BlacklistRule.merge("101:user001,user002,user003,mp_105qm", many, Set.of())));
        for (int i = 14; i < 20; i++) many.add(String.format("r3_abcdef_b%02d", i + 1));
        assertFalse(BlacklistRule.fits(BlacklistRule.merge("101:user001,user002,user003,mp_105qm", many, Set.of())));
    }

    @Test
    void rejectsMalformedValue() {
        assertThrows(IllegalArgumentException.class, () -> BlacklistRule.parse("user001,user002"));
        assertEquals(0, BlacklistRule.parse("101:").members().size());
    }
}
