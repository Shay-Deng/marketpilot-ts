package com.marketpilot.agentadapter.es;

import com.marketpilot.agentadapter.config.ApiException;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.marketpilot.agentadapter.config.AdapterProperties;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Component;

// 查底座已有的 ES 索引（Canal 从分库分表同步过来，设计 §和底座已有的 Canal + ES 怎么分工）：
//   big_market.user_raffle_order      用户抽奖单
//   big_market.raffle_activity_order  活动参与单（充值次数）
// 底座建索引时把 id 类字段映射成 text，所以过滤用 match_phrase；状态分布用 filters 聚合（text 字段不能 terms 聚合）
// ES 有同步延迟：结果里带上索引里最新一条的更新时间（syncedUpTo），调用方据此判断数据新鲜度
@Component
public class EsClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ORDERS = "big_market.user_raffle_order";
    private static final String ACTIVITY_ORDERS = "big_market.raffle_activity_order";
    private static final List<String> STATES = List.of("create", "used", "cancel");

    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(2)).build();
    private final String baseUrl;

    public EsClient(AdapterProperties props) {
        this.baseUrl = props.base().esUrl().replaceAll("/+$", "");
    }

    public record OrderPage(String dataAsOf, String syncedUpTo, long total, List<Map<String, Object>> orders) {}

    // 抽奖单明细：按用户 / 活动 / 状态 / 时段过滤，按下单时间倒序
    public OrderPage userRaffleOrders(String userId, String activityId, String state, String from, String to, int size) throws Exception {
        ObjectNode q = JSON.createObjectNode();
        q.put("size", Math.min(size, 500));
        q.put("track_total_hits", true);
        q.putArray("sort").addObject().putObject("_order_time").put("order", "desc");
        q.set("query", filter(userId, activityId, state, from, to, "_order_time"));
        JsonNode res = post("/" + ORDERS + "/_search", q);
        List<Map<String, Object>> orders = new ArrayList<>();
        for (JsonNode h : res.path("hits").path("hits")) {
            JsonNode s = h.path("_source");
            Map<String, Object> o = new LinkedHashMap<>();
            o.put("orderId", s.path("_order_id").asText());
            o.put("userId", s.path("_user_id").asText());
            o.put("activityId", s.path("_activity_id").asText());
            o.put("activityName", s.path("_activity_name").asText());
            o.put("strategyId", s.path("_strategy_id").asText());
            o.put("at", Instant.parse(toInstant(s.path("_order_time").asText())).toString());
            o.put("state", s.path("_order_state").asText());
            orders.add(o);
        }
        return new OrderPage(Instant.now().toString(), syncedUpTo(ORDERS), res.path("hits").path("total").path("value").asLong(), orders);
    }

    // 活动维度的低频统计：抽奖单总数、状态分布、按时段的抽奖量、参与单（充值）数量
    public Map<String, Object> raffleStats(String activityId, String from, String to, String interval) throws Exception {
        ObjectNode q = JSON.createObjectNode();
        q.put("size", 0);
        q.put("track_total_hits", true);
        q.set("query", filter(null, activityId, null, from, to, "_order_time"));
        ObjectNode aggs = q.putObject("aggs");
        ObjectNode filters = aggs.putObject("by_state").putObject("filters").putObject("filters");
        for (String s : STATES) filters.putObject(s).putObject("match_phrase").put("_order_state", s);
        // 时间范围内每个桶都返回（没数据的补 0），桶数设上限，防止一个很小的间隔把 ES 打爆
        long fromMs = Instant.parse(from).toEpochMilli();
        long toMs = Instant.parse(to).toEpochMilli();
        if ((toMs - fromMs) / intervalMs(interval) > 500) throw ApiException.invalid("时间范围 / 间隔超过 500 个桶，请放大间隔");
        ObjectNode hist = aggs.putObject("over_time").putObject("date_histogram")
                .put("field", "_order_time").put("fixed_interval", interval).put("min_doc_count", 0);
        hist.putObject("extended_bounds").put("min", fromMs).put("max", toMs);
        JsonNode res = post("/" + ORDERS + "/_search", q);

        Map<String, Object> byState = new LinkedHashMap<>();
        for (String s : STATES) byState.put(s, res.path("aggregations").path("by_state").path("buckets").path(s).path("doc_count").asLong());
        List<Map<String, Object>> histogram = new ArrayList<>();
        for (JsonNode b : res.path("aggregations").path("over_time").path("buckets")) {
            histogram.add(Map.of("at", Instant.ofEpochMilli(b.path("key").asLong()).toString(), "count", b.path("doc_count").asLong()));
        }
        // 参与单的下单时间被映射成 text，只能按 _create_time（date）过滤
        ObjectNode q2 = JSON.createObjectNode();
        q2.put("size", 0);
        q2.put("track_total_hits", true);
        q2.set("query", filter(null, activityId, null, from, to, "_create_time"));
        long activityOrders = post("/" + ACTIVITY_ORDERS + "/_search", q2).path("hits").path("total").path("value").asLong();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("dataAsOf", Instant.now().toString());
        out.put("syncedUpTo", syncedUpTo(ORDERS));
        out.put("activityId", activityId);
        out.put("window", Map.of("from", from, "to", to));
        out.put("totalRaffleOrders", res.path("hits").path("total").path("value").asLong());
        out.put("byState", byState);
        out.put("interval", interval);
        out.put("histogram", histogram);
        out.put("activityOrders", activityOrders);
        return out;
    }

    private static long intervalMs(String interval) {
        long n = Long.parseLong(interval.substring(0, interval.length() - 1));
        long unit = switch (interval.charAt(interval.length() - 1)) {
            case 's' -> 1_000L;
            case 'm' -> 60_000L;
            case 'h' -> 3_600_000L;
            default -> 86_400_000L;
        };
        return Math.max(1, n * unit);
    }

    public boolean healthy() {
        try {
            HttpResponse<String> r = http.send(HttpRequest.newBuilder(URI.create(baseUrl + "/_cluster/health")).timeout(Duration.ofSeconds(2)).GET().build(),
                    HttpResponse.BodyHandlers.ofString());
            return r.statusCode() == 200;
        } catch (Exception e) {
            return false;
        }
    }

    private ObjectNode filter(String userId, String activityId, String state, String from, String to, String timeField) {
        ObjectNode bool = JSON.createObjectNode();
        ArrayNode must = bool.putObject("bool").putArray("filter");
        if (userId != null) must.addObject().putObject("match_phrase").put("_user_id", userId);
        if (activityId != null) must.addObject().putObject("match_phrase").put("_activity_id", activityId);
        if (state != null) must.addObject().putObject("match_phrase").put("_order_state", state);
        if (from != null || to != null) {
            ObjectNode range = must.addObject().putObject("range").putObject(timeField);
            if (from != null) range.put("gte", from);
            if (to != null) range.put("lt", to);
        }
        return bool;
    }

    // 索引里最新一条记录的更新时间，近似 Canal 同步到了哪里
    private String syncedUpTo(String index) {
        try {
            ObjectNode q = JSON.createObjectNode();
            q.put("size", 0);
            q.putObject("aggs").putObject("latest").putObject("max").put("field", "_update_time");
            JsonNode v = post("/" + index + "/_search", q).path("aggregations").path("latest").path("value");
            return v.isNumber() ? Instant.ofEpochMilli(v.asLong()).toString() : null;
        } catch (Exception e) {
            return null;
        }
    }

    private JsonNode post(String path, JsonNode body) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(5))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                .build();
        HttpResponse<String> r = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (r.statusCode() >= 300) throw new IllegalStateException("ES " + r.statusCode() + ": " + r.body());
        return JSON.readTree(r.body());
    }

    // ES 里的时间形如 2026-12-03T02:03:14+08:00，统一转成 UTC
    private static String toInstant(String s) {
        return java.time.OffsetDateTime.parse(s).toInstant().toString();
    }
}
