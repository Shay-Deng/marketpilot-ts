package com.marketpilot.agentadapter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.marketpilot.agentadapter.command.TicketVerifier;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;

class TicketVerifierTest {
    private final AdapterProperties props = new AdapterProperties("t", "secret-1", null, null, 5, 500, null, null, null, null);
    private final TicketVerifier v = new TicketVerifier(props);
    private final Map<String, String> payload = Map.of("userId", "u1", "activityId", "100301", "orderId", "o1", "awardId", "101");

    private String ticket(String hash, Instant exp, String key) {
        Map<String, Object> c = new HashMap<>();
        c.put("ticketId", "tk1");
        c.put("type", "REISSUE_AWARD");
        c.put("idempotencyKey", key);
        c.put("payloadHash", hash);
        c.put("approver", "ops-1");
        c.put("expiresAt", exp.toString());
        return v.sign(c);
    }

    @Test
    void acceptsValidTicket() {
        String t = ticket(TicketVerifier.payloadHash(payload), Instant.now().plusSeconds(60), "k1");
        assertEquals("ops-1", v.verify(t, "REISSUE_AWARD", "k1", payload).approver());
    }

    @Test
    void rejectsTamperedPayloadExpiredAndForged() {
        String t = ticket(TicketVerifier.payloadHash(payload), Instant.now().plusSeconds(60), "k1");
        Map<String, String> other = new HashMap<>(payload);
        other.put("orderId", "o2");
        assertThrows(ApiException.class, () -> v.verify(t, "REISSUE_AWARD", "k1", other));
        assertThrows(ApiException.class, () -> v.verify(t, "REISSUE_AWARD", "k2", payload));
        String expired = ticket(TicketVerifier.payloadHash(payload), Instant.now().minusSeconds(1), "k1");
        assertThrows(ApiException.class, () -> v.verify(expired, "REISSUE_AWARD", "k1", payload));
        TicketVerifier forger = new TicketVerifier(new AdapterProperties("t", "other", null, null, 5, 500, null, null, null, null));
        assertThrows(ApiException.class, () -> new TicketVerifier(props).verify(
                forger.sign(Map.of("ticketId", "x", "type", "REISSUE_AWARD", "idempotencyKey", "k1", "payloadHash", TicketVerifier.payloadHash(payload), "approver", "a", "expiresAt", Instant.now().plusSeconds(60).toString())),
                "REISSUE_AWARD", "k1", payload));
    }

    // 与 TS 侧 canonicalJson 对拍的固定向量
    @Test
    void payloadHashIsStable() {
        assertEquals(TicketVerifier.payloadHash(Map.of("b", "2", "a", "1")), TicketVerifier.payloadHash(Map.of("a", "1", "b", "2")));
    }

    // TS 侧（packages/adapter-big-market/src/ticket.ts）签出来的票，Java 侧必须能验过：两边的规范化 JSON 和签名逐字节一致
    private static final Map<String, String> VECTOR_PAYLOAD = Map.of("userId", "mp_unlt", "activityId", "100301", "orderId", "776696283914", "awardId", "101", "note", "补发·测试");
    private static final String VECTOR_HASH = "ae673fd15db11bae199024ab555df08f0b52601c2fa6163880d0d0b51820c969";
    private static final String VECTOR_TICKET = "eyJhcHByb3ZlciI6Iua8lOekuuWuoeaJueS6uiIsImV4cGlyZXNBdCI6IjIwOTktMDEtMDFUMDA6MDA6MDAuMDAwWiIsImlkZW1wb3RlbmN5S2V5IjoicmVpc3N1ZTo3NzY2OTYyODM5MTQ6MTAxIiwicGF5bG9hZEhhc2giOiJhZTY3M2ZkMTVkYjExYmFlMTk5MDI0YWI1NTVkZjA4ZjBiNTI2MDFjMmZhNjE2Mzg4MGQwZDBiNTE4MjBjOTY5IiwidGlja2V0SWQiOiJ0ay12ZWN0b3IiLCJ0eXBlIjoiUkVJU1NVRV9BV0FSRCJ9.k37knyRzbfydms6SVQo_iERCIQSHv0p68LIWhkN7_w8";

    @Test
    void verifiesTicketSignedByTs() {
        assertEquals(VECTOR_HASH, TicketVerifier.payloadHash(VECTOR_PAYLOAD));
        TicketVerifier tv = new TicketVerifier(new AdapterProperties("t", "vector-secret", null, null, 5, 500, null, null, null, null));
        TicketVerifier.Claims c = tv.verify(VECTOR_TICKET, "REISSUE_AWARD", "reissue:776696283914:101", VECTOR_PAYLOAD);
        assertEquals("演示审批人", c.approver());
        assertEquals("tk-vector", c.ticketId());
    }
}
