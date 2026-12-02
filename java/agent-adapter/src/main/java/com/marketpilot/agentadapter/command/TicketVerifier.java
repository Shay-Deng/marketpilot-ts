package com.marketpilot.agentadapter.command;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Map;
import java.util.TreeMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

// 审批票据校验（设计 §命令信封：审批票据绑定 payload 哈希；决策表 #6：权限边界放在执行方）
// 票据 = base64url(声明 JSON) + "." + base64url(HMAC-SHA256(密钥, 前半段))
// 声明：ticketId、type、idempotencyKey、payloadHash、approver、expiresAt
// 密钥只有 MarketPilot gateway（人工审批通过时签发）和这里知道；worker / 模型拿不到，伪造不了
@Component
public class TicketVerifier {
    private static final ObjectMapper JSON = new ObjectMapper().configure(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS, true);

    private final byte[] secret;

    public TicketVerifier(AdapterProperties props) {
        this.secret = props.ticketSecret() == null ? new byte[0] : props.ticketSecret().getBytes(StandardCharsets.UTF_8);
    }

    public record Claims(String ticketId, String type, String idempotencyKey, String payloadHash, String approver, Instant expiresAt) {}

    public Claims verify(String ticket, String type, String idempotencyKey, Map<String, String> payload) {
        if (secret.length == 0) throw ApiException.denied("命令网关没有配置票据密钥，拒绝所有写操作");
        if (ticket == null || !ticket.contains(".")) throw ApiException.denied("缺少审批票据");
        String[] parts = ticket.split("\\.", 2);
        byte[] expected = hmac(parts[0]);
        byte[] got;
        try {
            got = Base64.getUrlDecoder().decode(parts[1]);
        } catch (IllegalArgumentException e) {
            throw ApiException.denied("票据签名格式错误");
        }
        if (!MessageDigest.isEqual(expected, got)) throw ApiException.denied("票据签名不对");
        JsonNode c;
        try {
            c = JSON.readTree(Base64.getUrlDecoder().decode(parts[0]));
        } catch (Exception e) {
            throw ApiException.denied("票据内容无法解析");
        }
        Claims claims = new Claims(c.path("ticketId").asText(), c.path("type").asText(), c.path("idempotencyKey").asText(),
                c.path("payloadHash").asText(), c.path("approver").asText(), Instant.parse(c.path("expiresAt").asText()));
        if (Instant.now().isAfter(claims.expiresAt())) throw ApiException.denied("票据已过期");
        if (!claims.type().equals(type)) throw ApiException.denied("票据批准的是 " + claims.type() + "，不是 " + type);
        if (!claims.idempotencyKey().equals(idempotencyKey)) throw ApiException.denied("票据和幂等键不匹配");
        // 审批后改了参数（换了订单、换了用户），哈希就对不上
        if (!claims.payloadHash().equals(payloadHash(payload))) throw ApiException.denied("票据批准的参数和本次提交的不一致");
        return claims;
    }

    // payload 规范化：键排序后的 JSON（值都是字符串），再取 SHA-256 十六进制。TS 侧 canonicalJson 与之相同
    public static String payloadHash(Map<String, String> payload) {
        try {
            byte[] json = JSON.writeValueAsBytes(new TreeMap<>(payload));
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(json));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private byte[] hmac(String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    // 只给测试用：用同一把密钥签一张票
    public String sign(Map<String, Object> claims) {
        try {
            String head = Base64.getUrlEncoder().withoutPadding().encodeToString(JSON.writeValueAsBytes(new TreeMap<>(claims)));
            return head + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(hmac(head));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }
}
