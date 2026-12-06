package com.marketpilot.agentadapter.inject;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class WelcomeCreditServiceTest {
    @Test
    void 金额在50到100之间且同一用户每次一样() {
        for (String u : new String[] {"guest_abc123", "guest_zz", "mp_test_1", "user001"}) {
            int a = WelcomeCreditService.amountFor(u);
            assertTrue(a >= 50 && a <= 100, u + " → " + a);
            assertEquals(a, WelcomeCreditService.amountFor(u));
        }
    }
}
